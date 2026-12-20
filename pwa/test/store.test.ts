import { importAccountKey, importPsk, toBase64 } from "@seance/shared";
import { afterEach, beforeAll, beforeEach, describe, expect, jest, test } from "bun:test";
import {
  ATTACHMENT_LIMITS,
  CAPABILITIES,
  localTimeZone,
  nextSlot,
  REPEAT_LIMITS,
  accountRecord,
  METRICS_MAX_POINTS,
  QUEUE_MAX_TASKS,
  RelayClient,
  RequestFailure,
  TASK_REQUEST_LIMITS,
  TASK_SPEC_LIMITS,
  withReportInstruction,
  type Decision,
  type ArchiveMetricsRequest,
  type ArchiveStatusReply,
  type ArchiveStatusResponse,
  type ArchivedTask,
  type ArchiveTasksReply,
  type ArchiveTasksRequest,
  type ArchivistEntry,
  type AttachmentRefusal,
  type AttachmentUploaded,
  type DiscardReply,
  type DiscardRequest,
  type ExclaveInfo,
  type ErrorResponse,
  type Machine,
  type RequestOp,
  type MetricsReply,
  type MetricsRequest,
  type MetricsSeries,
  type PassReply,
  type PauseReply,
  type PauseRequest,
  type SetLimitsReply,
  type SetLimitsRequest,
  type QueueChanged,
  type QueueReply,
  type QueueRequest,
  type RelayState,
  type ResumeOutcome,
  type ResumeRequest,
  type RoutePreviewReply,
  type StoreRefusal,
  type AutonomyLevel,
  type AmendRequest,
  type Task,
  type TaskCreated,
  type TaskLookup,
  type TaskReply,
  type TaskRequest,
  type UploadOptions,
} from "@seance/shared";
import { openDeepLink } from "../src/deep-link.ts";
import { DEFAULT_FORM, HELD_MAX, HELD_MAX_AGE_MS, WORKTREE_REPOS_MAX, type HeldTask } from "../src/state.ts";
import { deriveWork } from "../src/work-view.ts";
import { deriveView } from "../src/view.ts";
import { REPEAT_DRAFT } from "../src/repeat-form.ts";
import { describeVerdict } from "../src/verdict-view.ts";
import { PREVIEW_DEBOUNCE_MS, PREVIEW_RETRY_MS, QUEUE_POLL_MS, QUEUE_POLLS } from "../src/scheduler-store.ts";
import { OLDER_READ_ON_MAX, OLDER_SEARCH_MS } from "../src/older-store.ts";
import { deriveOlder } from "../src/older-view.ts";
import { HELD_FILE_UNREAD, Store, UNDO_WINDOW_MS } from "../src/store.ts";
import { VERIFY_WAIT_MS } from "../src/upload-queue.ts";
import {
  mintFileKey,
  notRestoredText,
  restoredFile,
  restoredPending,
  STORED_MAX_AGE_MS,
  type PickedFile,
} from "../src/attachments.ts";
import { pollUntil } from "./poll.ts";
import { fakeHistory, installBrowserGlobals, setVisibility } from "./stubs.ts";

installBrowserGlobals();

let key: CryptoKey;
let accountKey: CryptoKey;

beforeAll(async () => {
  const psk = toBase64(new Uint8Array(32).fill(3));
  key = await importPsk(psk);
  accountKey = await importAccountKey(psk);
});

/** Never started, so nothing dials: the store is the subject here, not the transport. */
function idleClient(): RelayClient {
  return new RelayClient({ url: "ws://127.0.0.1:1/app", token: "unused", key });
}

describe("store notifications", () => {
  // attach() re-reads the relay state the constructor already stored, which on
  // every mount is the identical object — one render for nothing, and one
  // needless re-arm of main.tsx's persist debounce.
  test("attaching to an unchanged client notifies nobody", () => {
    const store = new Store(idleClient());
    let notifications = 0;
    store.subscribe(() => {
      notifications += 1;
    });

    const before = store.getState();
    const detach = store.attach();
    detach();

    expect(notifications).toBe(0);
    expect(store.getState()).toBe(before);
  });

  test("a patch that does change something still notifies", () => {
    const store = new Store(idleClient());
    let notifications = 0;
    store.subscribe(() => {
      notifications += 1;
    });

    store.setPrompt("port the pane");

    expect(notifications).toBe(1);
    expect(store.getState().form.prompt).toBe("port the pane");
  });
});

/**
 * The six-second window is real time, which no test should wait out. setTimeout
 * is a host boundary like `document` and `history`, so it is stubbed rather than
 * injected: the callback is captured and fired by hand.
 */
function captureUndoTimer(): { fire: () => void; armed: () => boolean; restore: () => void } {
  const realSet = globalThis.setTimeout;
  const realClear = globalThis.clearTimeout;
  let pending: (() => void) | null = null;

  // defineProperty like installBrowserGlobals: assigning over the overloaded
  // globals would need a cast to type a stub this narrow.
  Object.defineProperty(globalThis, "setTimeout", {
    value: (callback: () => void, ms: number) => {
      if (ms !== UNDO_WINDOW_MS) return realSet(callback, ms);
      pending = callback;
      return 0;
    },
    configurable: true,
  });
  // The undo window is the only timer these tests put in flight, so cancelling
  // anything means cancelling that one.
  Object.defineProperty(globalThis, "clearTimeout", {
    value: (): void => {
      pending = null;
    },
    configurable: true,
  });

  return {
    fire: () => {
      const callback = pending;
      pending = null;
      callback?.();
    },
    armed: () => pending !== null,
    restore: () => {
      Object.defineProperty(globalThis, "setTimeout", { value: realSet, configurable: true });
      Object.defineProperty(globalThis, "clearTimeout", { value: realClear, configurable: true });
    },
  };
}

describe("clearing the prompt", () => {
  let timer: ReturnType<typeof captureUndoTimer>;

  beforeEach(() => {
    timer = captureUndoTimer();
  });

  afterEach(() => timer.restore());

  test("clearing empties the field and stashes what it held", () => {
    const store = new Store(idleClient(), { ...DEFAULT_FORM, prompt: "port the pane" });

    store.clearPrompt();

    expect(store.getState().form.prompt).toBe("");
    expect(store.getState().promptUndo).toBe("port the pane");
  });

  test("undo puts the text back and retires the offer", () => {
    const store = new Store(idleClient(), { ...DEFAULT_FORM, prompt: "port the pane" });
    store.clearPrompt();

    store.undoClear();

    expect(store.getState().form.prompt).toBe("port the pane");
    expect(store.getState().promptUndo).toBeNull();
    expect(timer.armed()).toBe(false);
  });

  test("the offer expires when the window runs out", () => {
    const store = new Store(idleClient(), { ...DEFAULT_FORM, prompt: "port the pane" });
    store.clearPrompt();

    timer.fire();

    expect(store.getState().promptUndo).toBeNull();
    // Nothing to put back: undo after the window is a no-op, not an empty restore.
    store.undoClear();
    expect(store.getState().form.prompt).toBe("");
  });

  test("typing drops the offer", () => {
    const store = new Store(idleClient(), { ...DEFAULT_FORM, prompt: "port the pane" });
    store.clearPrompt();

    store.setPrompt("p");

    expect(store.getState().promptUndo).toBeNull();
    expect(timer.armed()).toBe(false);
  });

  test("clearing an empty prompt offers nothing to undo", () => {
    const store = new Store(idleClient());
    let notifications = 0;
    store.subscribe(() => {
      notifications += 1;
    });

    store.clearPrompt();

    expect(store.getState().promptUndo).toBeNull();
    expect(notifications).toBe(0);
  });

  test("detaching cancels a pending expiry", () => {
    const store = new Store(idleClient(), { ...DEFAULT_FORM, prompt: "port the pane" });
    const detach = store.attach();
    store.clearPrompt();

    detach();

    expect(timer.armed()).toBe(false);
  });
});

describe("layers and history", () => {
  let fake: ReturnType<typeof fakeHistory>;

  afterEach(() => fake.restore());

  test("stacked layers record their depth and back closes them one at a time", () => {
    fake = fakeHistory();
    const store = new Store(idleClient());

    store.openSettings();
    store.openSheet("modelEffort");
    expect(fake.entries()).toMatchObject([null, { seance: "layer", depth: 1 }, { seance: "layer", depth: 2 }]);

    store.dismissLayer();
    fake.settle(store);
    expect(store.getState().sheet).toBeNull();
    expect(store.getState().settings).toBe(true);

    store.dismissLayer();
    fake.settle(store);
    expect(store.getState().settings).toBe(false);
    expect(fake.index()).toBe(0);
  });

  test("fleet is one layer over the form: back returns to the form and drops its chart", async () => {
    fake = fakeHistory();
    const store = new Store(idleClient());

    store.openFleet();
    // An idle client has no socket, so the chart settles on its failure line.
    await store.showHistory({ kind: "machine", deviceId: "dev-1" }, "24h");
    expect(store.getState().history?.result.kind).toBe("failed");
    expect(fake.entries()).toMatchObject([null, { depth: 1 }]);

    store.dismissLayer();
    fake.settle(store);
    expect(store.getState()).toMatchObject({ fleet: false, settings: false, history: null });
    expect(fake.index()).toBe(0);
  });

  test("Fleet takes the Work drawer's entry, and the drawer opens over Fleet on one of its own", () => {
    fake = fakeHistory();
    const store = new Store(idleClient());

    store.openWork();
    store.openFleet();
    expect(store.getState()).toMatchObject({ work: false, fleet: true });
    expect(fake.entries()).toMatchObject([null, { depth: 1 }]);

    store.openWork();
    expect(store.getState()).toMatchObject({ work: true, fleet: true });
    expect(fake.index()).toBe(2);

    // Back closes the drawer onto the screen it slid over, then that screen.
    store.dismissLayer();
    fake.settle(store);
    expect(store.getState()).toMatchObject({ work: false, fleet: true });
    expect(fake.index()).toBe(1);

    store.openWork();
    store.openFleet();
    fake.settle(store);
    expect(store.getState()).toMatchObject({ work: false, fleet: true });
    expect(fake.index()).toBe(1);

    store.dismissLayer();
    fake.settle(store);
    expect(store.getState()).toMatchObject({ work: false, fleet: false });
    expect(fake.index()).toBe(0);
  });

  test("the Work toggle opens the drawer and closes it only as the top layer; on a desk it flips the column", () => {
    fake = fakeHistory();
    const store = new Store(idleClient());

    store.toggleWork();
    expect(store.getState().work).toBe(true);
    expect(fake.index()).toBe(1);

    // A sheet over the drawer: the toggle is under it, and closes nothing past it.
    store.openOlderSheet("repo");
    store.toggleWork();
    fake.settle(store);
    expect(store.getState()).toMatchObject({ work: true, older: { sheet: "repo" } });
    store.dismissLayer();
    fake.settle(store);

    store.toggleWork();
    fake.settle(store);
    expect(store.getState().work).toBe(false);
    expect(fake.index()).toBe(0);

    store.setWide(true);
    expect(store.getState().workColumn).toBe(true);
    store.toggleWork();
    expect(store.getState()).toMatchObject({ work: false, workColumn: false });
    // A link, a Fleet row or a verdict asking for Work brings the column back.
    store.openWork();
    expect(store.getState()).toMatchObject({ work: false, workColumn: true });
    expect(fake.index()).toBe(0);
  });

  test("Settings over a screen closes first, and a screen opened over Settings goes beneath it", () => {
    fake = fakeHistory();
    const store = new Store(idleClient());

    store.openFleet();
    store.openSettings();
    store.dismissLayer();
    fake.settle(store);
    expect(store.getState()).toMatchObject({ fleet: true, settings: false });
    expect(fake.index()).toBe(1);

    // A deep link while Settings holds unsaved credentials: Settings stays up, the screen switches beneath it.
    store.openSettings();
    store.openWork();
    fake.settle(store);
    expect(store.getState()).toMatchObject({ work: true, fleet: true, settings: true });
    expect(fake.index()).toBe(3);

    store.dismissLayer();
    fake.settle(store);
    expect(store.getState()).toMatchObject({ work: true, fleet: true, settings: false });
    expect(fake.index()).toBe(2);

    store.dismissLayer();
    fake.settle(store);
    expect(store.getState()).toMatchObject({ work: false, fleet: true, settings: false });
    expect(fake.index()).toBe(1);
  });

  test("a screen opened over Settings on the form takes an entry of its own", () => {
    fake = fakeHistory();
    const store = new Store(idleClient());

    store.openSettings();
    store.openFleet();
    fake.settle(store);
    expect(store.getState()).toMatchObject({ fleet: true, settings: true });
    expect(fake.index()).toBe(2);

    store.dismissLayer();
    fake.settle(store);
    expect(store.getState()).toMatchObject({ fleet: true, settings: false });
    store.dismissLayer();
    fake.settle(store);
    expect(store.getState()).toMatchObject({ fleet: false });
    expect(fake.index()).toBe(0);
  });

  test("the drawer opened right after a dialog's close was asked pops no entry twice", () => {
    fake = fakeHistory();
    const store = new Store(idleClient());

    store.openFleet();
    store.openAccountRename("acct-a");
    store.closeAccountRename();
    store.openWork();
    fake.settle(store);
    expect(store.getState()).toMatchObject({ work: true, fleet: true, accounts: { renaming: null } });
    expect(fake.index()).toBe(2);
  });

  test("the menu's Prompt right after a dialog's close was asked lands on the form once", () => {
    fake = fakeHistory();
    const store = new Store(idleClient());

    store.openFleet();
    store.openAccountRename("acct-a");
    store.closeAccountRename();
    store.showPrompt();
    fake.settle(store);
    expect(store.getState()).toMatchObject({ fleet: false, accounts: { renaming: null } });
    expect(fake.index()).toBe(0);
  });

  test("a second back still in flight keeps the first one's popstate from clearing the count", () => {
    fake = fakeHistory();
    const store = new Store(idleClient());

    store.openFleet();
    store.openAccountRename("acct-a");
    store.dismissLayer();
    store.dismissLayer();
    store.showPrompt();
    fake.settleOne(store);
    expect(store.getState()).toMatchObject({ fleet: true, accounts: { renaming: null } });
    store.showPrompt();
    fake.settle(store);
    expect(store.getState().fleet).toBe(false);
    expect(fake.index()).toBe(0);
  });

  test("a link while Settings' own close is still pending opens the drawer over the screen, and back closes it", () => {
    fake = fakeHistory();
    const store = new Store(idleClient());

    store.openFleet();
    store.openSettings();
    store.dismissLayer();
    store.openWork();
    fake.settle(store);
    expect(store.getState()).toMatchObject({ work: true, fleet: true, settings: false });
    expect(fake.index()).toBe(2);

    store.dismissLayer();
    fake.settle(store);
    expect(store.getState()).toMatchObject({ work: false, fleet: true, settings: false });
    expect(fake.index()).toBe(1);
  });

  test("a link while Settings is open over a verdict opens beneath it; back reaches the screen, then the verdict", async () => {
    fake = fakeHistory();
    const { store } = await followedAndListed(new ScriptedClient());
    store.dismissLayer();
    fake.settle(store);
    expect(store.getState()).toMatchObject({ work: false });
    expect(store.getState().verdict).not.toBeNull();
    expect(fake.index()).toBe(1);

    store.openSettings();
    store.openFleet();
    fake.settle(store);
    expect(store.getState()).toMatchObject({ fleet: true, settings: true });
    expect(fake.index()).toBe(3);

    store.dismissLayer();
    fake.settle(store);
    expect(store.getState()).toMatchObject({ fleet: true, settings: false });
    expect(fake.index()).toBe(2);

    store.dismissLayer();
    fake.settle(store);
    expect(store.getState().fleet).toBe(false);
    expect(store.getState().verdict).not.toBeNull();
    expect(fake.index()).toBe(1);
  });

  test("the menu's Prompt right after a retry gave its held entry back still closes the screen opened since", async () => {
    fake = fakeHistory();
    const client = new ScriptedClient();
    client.onCreate = async () => {
      throw new RequestFailure("timeout", "store-put timed out after 10000ms", "relay");
    };
    const store = new Store(client, { ...DEFAULT_FORM, prompt: "fix it" });
    await store.spawn();
    const failed = store.getState().verdict;
    if (failed?.kind !== "unqueued") throw new Error("expected unqueued");
    fake.settle(store);

    // A retry with nothing to put ends without a verdict: the held entry is given back.
    store.retrySpawn({ kind: "unqueued", message: failed.message, mayHaveLanded: false });
    await new Promise((resolve) => {
      setTimeout(resolve, 0);
    });
    store.openFleet();
    store.showPrompt();
    fake.settle(store);
    expect(store.getState().fleet).toBe(false);
    expect(fake.index()).toBe(0);
  });

  test("showPrompt with nothing open traverses nothing, and from Fleet lands on the form", () => {
    fake = fakeHistory();
    const store = new Store(idleClient());

    store.showPrompt();
    fake.settle(store);
    expect(fake.index()).toBe(0);

    store.openFleet();
    store.showPrompt();
    fake.settle(store);
    expect(store.getState().fleet).toBe(false);
    expect(fake.index()).toBe(0);
  });

  test("on a desk Fleet opens as one invisible entry and closes nothing over it", () => {
    fake = fakeHistory();
    const store = new Store(idleClient());
    store.setWide(true);

    store.openSettings();
    store.openFleet();
    fake.settle(store);
    expect(store.getState()).toMatchObject({ fleet: true, settings: true });
    expect(fake.index()).toBe(2);
  });

  test("a switch away from the Queue with Older's sheet open gives back both entries and clears the focus", () => {
    fake = fakeHistory();
    const store = new Store(idleClient());

    store.focusTask("t-1");
    store.openWork();
    store.openOlderSheet("repo");
    expect(fake.index()).toBe(2);
    store.openFleet();
    fake.settle(store);
    expect(store.getState()).toMatchObject({
      work: false,
      fleet: true,
      focusedTask: null,
      older: { sheet: null },
    });
    expect(fake.index()).toBe(1);
  });

  test("the drawer closes the dialog over the screen it slides over and takes that dialog's entry", () => {
    fake = fakeHistory();
    const store = new Store(idleClient());

    store.openFleet();
    store.openAccountRename("acct-a");
    store.openWork();
    expect(store.getState()).toMatchObject({ work: true, fleet: true, accounts: { renaming: null } });
    fake.settle(store);
    expect(fake.index()).toBe(2);
    expect(store.getState().work).toBe(true);
  });

  test("back from a Queue opened over a verdict returns to it; the menu's Prompt lands on the form", async () => {
    fake = fakeHistory();
    const { store } = await followedAndListed(new ScriptedClient());
    expect(fake.index()).toBe(2);

    store.dismissLayer();
    fake.settle(store);
    expect(store.getState().work).toBe(false);
    expect(store.getState().verdict).not.toBeNull();

    store.openWork();
    store.showPrompt();
    fake.settle(store);
    expect(store.getState()).toMatchObject({ work: false, verdict: null });
    expect(fake.index()).toBe(0);
  });

  test("a chart closed before its answer stays closed", async () => {
    fake = fakeHistory();
    const store = new Store(idleClient());

    const answered = store.showHistory({ kind: "machine", deviceId: "dev-1" }, "6h");
    expect(store.getState().history).toMatchObject({ range: "6h", result: { kind: "loading" } });
    // 6h on the raw tier is exactly the per-request point cap.
    const asked = store.getState().history;
    expect(asked === null ? null : (asked.to - asked.from) / asked.step + 1).toBe(720);
    store.hideHistory();
    await answered;

    expect(store.getState().history).toBeNull();
  });

  test("an account chart asks for its account's series, and still narrows a reply that ignored the ask", async () => {
    fake = fakeHistory();
    const seen: MetricsRequest[] = [];
    // A daemon that predates `labels`: every exclave's quota comes back whatever was asked.
    const client = new (class extends RelayClient {
      override async metrics(_deviceId: string, request: MetricsRequest): Promise<MetricsReply | null> {
        seen.push(request);
        const quota = (account: string, value: number): MetricsSeries => ({
          metric: "quota_5h_pct",
          labels: { machine: "mac", exclave: account, account },
          points: [[request.to, value]],
        });
        return { series: [quota("acct-a", 40), quota("acct-b", 90)] };
      }
    })({ url: "ws://127.0.0.1:1/app", token: "unused", key });
    const store = new Store(client);

    await store.showHistory({ kind: "account", accountId: "acct-a", deviceId: "dev-1" }, "30d");
    expect(seen[0]?.labels).toEqual({ account: "acct-a" });
    const result = store.getState().history?.result;
    expect(result?.kind === "ok" ? result.series.map((s) => s.points[0]?.[1]) : result).toEqual([40]);

    // A machine chart is the daemon's own load: no matcher.
    await store.showHistory({ kind: "machine", deviceId: "dev-1" }, "6h");
    expect(seen[1]?.labels).toBeUndefined();
  });

  test("a chart opened without a range keeps the last one picked, across targets and a close", async () => {
    fake = fakeHistory();
    const store = new Store(idleClient());

    await store.showHistory({ kind: "machine", deviceId: "dev-1" });
    expect(store.getState().history?.range).toBe("24h");

    await store.showHistory({ kind: "machine", deviceId: "dev-1" }, "6h");
    store.hideHistory();
    await store.showHistory({ kind: "machine", deviceId: "dev-2" });
    expect(store.getState().history?.range).toBe("6h");
  });

  test("a sheet already open is replaced without a second entry", () => {
    fake = fakeHistory();
    const store = new Store(idleClient());

    store.openSheet("modelEffort");
    store.openSheet("machineAccount");

    expect(fake.entries()).toHaveLength(2);
    store.dismissLayer();
    fake.settle(store);
    expect(store.getState().sheet).toBeNull();
    expect(fake.index()).toBe(0);
  });

  test("an option opened from More options replaces it, and a pick there lands back on the form", () => {
    fake = fakeHistory();
    const store = new Store(idleClient());

    store.openSheet("more");
    store.openSheet("autonomy");
    expect(store.getState().sheet).toBe("autonomy");
    expect(fake.entries()).toHaveLength(2);

    store.setAutonomy("auto");
    fake.settle(store);
    expect(store.getState()).toMatchObject({ sheet: null, autonomy: "auto" });
    expect(fake.index()).toBe(0);
  });

  test("an option opened from More options whose picks do not dismiss is closed back to the form", () => {
    fake = fakeHistory();
    const store = new Store(idleClient());

    store.openSheet("more");
    store.openSheet("notBefore");
    store.dismissLayer();
    fake.settle(store);
    expect(store.getState().sheet).toBeNull();
    expect(fake.index()).toBe(0);
  });

  // The form's chip clears with no sheet up: nothing else open may close with it.
  test("setting autonomy with no sheet open leaves other layers alone", () => {
    fake = fakeHistory();
    const store = new Store(idleClient());

    store.setAutonomy("auto");
    store.openSettings();
    store.setAutonomy("checkpoint");
    fake.settle(store);

    expect(store.getState()).toMatchObject({ settings: true, autonomy: "checkpoint" });
    expect(fake.index()).toBe(1);
  });

  // A reload with settings open (saving credentials, a service worker update)
  // resumes on its entry with nothing showing; back from there must be the OS's.
  test("launching on an entry whose layers are gone steps back to the base", () => {
    fake = fakeHistory([null, { seance: "layer", depth: 1 }, { seance: "layer", depth: 2 }]);
    const store = new Store(idleClient());

    const detach = store.attach();
    fake.settle(store);
    detach();

    expect(fake.index()).toBe(0);
  });

  test("entries from before depth was recorded are skipped one per popstate", () => {
    fake = fakeHistory([null, { seance: "layer" }, { seance: "layer" }, { seance: "layer" }]);
    const store = new Store(idleClient());

    const detach = store.attach();
    fake.settle(store);
    detach();

    expect(fake.index()).toBe(0);
  });

  // Opened before the launch-time skip ran: the sheet's own depth is 1, the same
  // as the stale entry under it, so only the owner tells them apart.
  test("back onto a stale entry under a live layer skips past it", () => {
    fake = fakeHistory([null, { seance: "layer", depth: 1 }]);
    const store = new Store(idleClient());

    store.openSheet("modelEffort");
    store.dismissLayer();
    fake.settle(store);

    expect(store.getState().sheet).toBeNull();
    expect(fake.index()).toBe(0);
  });

  // Forward can't reopen the layer an entry was pushed for, so it steps back off
  // it; left in place, the next layer's back would land on it and close nothing.
  test("forward onto a closed layer's entry steps back, and the next back still closes", () => {
    fake = fakeHistory();
    const store = new Store(idleClient());

    store.openSettings();
    store.dismissLayer();
    fake.settle(store);
    fake.forward();
    fake.settle(store);
    expect(fake.index()).toBe(0);

    store.openSettings();
    store.dismissLayer();
    fake.settle(store);
    expect(store.getState().settings).toBe(false);
    expect(fake.index()).toBe(0);
  });

  test("a machine or account pick keeps the sheet open on its own entry, and back closes only it", () => {
    fake = fakeHistory();
    const store = new Store(idleClient());

    store.openSettings();
    store.openSheet("machineAccount");
    store.pickMachine("m-1");
    store.pickAccount("acct-1");
    fake.settle(store);
    expect(store.getState().sheet).toBe("machineAccount");
    expect(fake.index()).toBe(2);

    store.dismissLayer();
    fake.settle(store);
    expect(store.getState().sheet).toBeNull();
    expect(store.getState().settings).toBe(true);
    expect(fake.index()).toBe(1);
  });

  // The verdict's entry sits under the sheet's; a pick clears the verdict, so it gives one entry back and the
  // sheet's depth still matches what back closes.
  test("a pick over a verdict clears it and keeps the sheet, and back then closes the sheet onto the form", async () => {
    fake = fakeHistory();
    const client = new ScriptedClient();
    client.onCreate = async () => {
      throw new RequestFailure("timeout", "store-put timed out after 10000ms", "relay");
    };
    const store = new Store(client, { ...DEFAULT_FORM, prompt: "fix it" });
    await store.spawn();
    expect(store.getState().verdict).not.toBeNull();
    fake.settle(store);

    store.openSheet("machineAccount");
    store.pickMachine(null);
    fake.settle(store);
    expect(store.getState()).toMatchObject({ verdict: null, sheet: "machineAccount" });

    store.dismissLayer();
    fake.settle(store);
    expect(store.getState().sheet).toBeNull();
    expect(fake.index()).toBe(0);
  });

  // The other order: the verdict lands over a sheet that is already open, so its entry sits above the sheet's.
  test("a verdict landing over an open sheet, then a pick and back, closes the sheet onto the form", async () => {
    fake = fakeHistory();
    const client = new ScriptedClient();
    let fail: () => void = () => {};
    client.onCreate = () =>
      new Promise((_, reject) => {
        fail = () => reject(new RequestFailure("timeout", "store-put timed out after 10000ms", "relay"));
      });
    const store = new Store(client, { ...DEFAULT_FORM, prompt: "fix it" });
    const spawned = store.spawn();
    await until(() => client.creates.length === 1, "the send");
    store.openSheet("machineAccount");
    fake.settle(store);
    fail();
    await spawned;
    fake.settle(store);
    expect(store.getState().verdict).not.toBeNull();

    store.pickMachine(null);
    fake.settle(store);
    expect(store.getState()).toMatchObject({ verdict: null, sheet: "machineAccount" });

    store.dismissLayer();
    fake.settle(store);
    expect(store.getState().sheet).toBeNull();
    expect(fake.index()).toBe(0);
  });

  test("a model pick with an effort sets both and closes the sheet; without one it keeps an offered effort", () => {
    fake = fakeHistory();
    const store = new Store(idleClient(), { ...DEFAULT_FORM, effort: "low" });

    store.openSheet("modelEffort");
    store.setModel({ agent: "claude", model: "sonnet" });
    fake.settle(store);
    expect(store.getState().form).toMatchObject({ model: "sonnet", effort: "low" });
    expect(store.getState().sheet).toBeNull();
    expect(fake.index()).toBe(0);

    store.openSheet("modelEffort");
    store.setModel({ agent: "claude", model: "opus" }, "xhigh");
    fake.settle(store);
    expect(store.getState().form).toMatchObject({ model: "opus", effort: "xhigh" });
    expect(store.getState().sheet).toBeNull();
    expect(fake.index()).toBe(0);
  });
});

/**
 * A client whose scheduler answers are the test's: registry state it sets, and
 * `route-preview`, the store put, `queue` and the queue actions answered by
 * scripts, `queue-changed` nudges emitted on demand. The relay is a
 * network boundary; the real client meets the real relay in client.test.ts.
 */
const ARCHIVE_STATUS: ArchiveStatusResponse = {
  ok: true,
  onlineSince: 1,
  lastIngest: { store: 2, registry: null, status: null, pull: null },
  tasks: { rows: 1, oldest: 1 },
  samples: { rows: 2, oldest: 1 },
  events: { rows: 3, oldest: 1 },
  database: { archiveBytes: 10, metricsBytes: 20 },
  countedAt: 3,
};

function archivistEntry(deviceId: string, connected = true): ArchivistEntry {
  return { deviceId, name: "archive", platform: "linux", connected, lastSeen: 1 };
}

class ScriptedClient extends RelayClient {
  relay: RelayState;
  readonly listeners = new Set<() => void>();
  readonly previews: TaskRequest[] = [];
  onPreview: () => Promise<RoutePreviewReply | null> = async () => ({ decision: DECISION });
  /** Every task a create was handed, in order: a retry shows up as the same task again. */
  readonly creates: Task[] = [];
  onCreate: (task: Task) => Promise<TaskCreated | StoreRefusal | null> = async () => ({
    ok: true,
    landedEarlier: false,
  });
  readonly queueRequests: QueueRequest[] = [];
  onQueue: (request: QueueRequest) => Promise<QueueReply | null> = async () => ({ tasks: [QUEUED], at: 1 });
  onCancel: (taskId: string) => Promise<TaskReply | null> = async (id) => ({
    task: { ...QUEUED, id, state: "cancelled" },
  });
  onMarkDone: (taskId: string) => Promise<TaskReply | null> = async (id) => ({
    task: { ...QUEUED, id, state: "done", doneBy: "manual" },
  });
  readonly runNows: string[] = [];
  onRunNow: (taskId: string) => Promise<TaskReply | null> = async (id) => ({
    task: { ...QUEUED, id, state: "reserved" },
  });
  readonly passes: string[] = [];
  onPass: (taskId: string) => Promise<PassReply | null> = async (id) => ({
    task: { ...QUEUED, id, state: "superseded", successor: "t-next" },
    successorId: "t-next",
    successor: null,
  });
  onPause: (request: PauseRequest) => Promise<PauseReply | null> = async () => ({
    holds: [{ until: "resume", at: 5 }],
  });
  onResume: (request: ResumeRequest) => Promise<PauseReply | null> = async () => ({ holds: [] });
  readonly limitRequests: SetLimitsRequest[] = [];
  onSetLimits: (request: SetLimitsRequest) => Promise<SetLimitsReply | null> = async (request) => ({
    limits: request.fleet === null ? {} : { fleet: request.fleet },
  });
  /** How many times the archivist's counts were asked for. */
  archiveAsks = 0;
  onArchiveStatus: () => Promise<ArchiveStatusReply | null> = async () => ARCHIVE_STATUS;
  readonly nudgeListeners = new Set<(change: QueueChanged) => void>();
  readonly getTasks: string[] = [];
  readonly discards: DiscardRequest[] = [];
  onDiscard: (request: DiscardRequest) => Promise<DiscardReply | null> = async ({ taskId }) => ({ taskId });
  /** The store's own answer for one task: by default it holds whatever is asked about. */
  onGetTask: (taskId: string) => Promise<TaskLookup | StoreRefusal | null> = async (id) => ({
    ok: true,
    task: { version: 1, task: { ...QUEUED, id } },
  });

  /** Every daemon `metrics` read, and every archive one, in order. */
  readonly metricsAsks: { readonly deviceId: string; readonly request: MetricsRequest }[] = [];
  onMetrics: (request: MetricsRequest) => Promise<MetricsReply | null> = async () => ({ series: [] });
  readonly archiveMetricsAsks: ArchiveMetricsRequest[] = [];
  onArchiveMetrics: (request: ArchiveMetricsRequest) => Promise<MetricsReply | null> = async () => ({ series: [] });
  /** Every `archive-tasks` page asked for, in order. */
  readonly archiveTaskAsks: ArchiveTasksRequest[] = [];
  onArchiveTasks: (request: ArchiveTasksRequest) => Promise<ArchiveTasksReply | null> = async () => ({
    ok: true,
    tasks: [],
    total: 0,
    next: null,
  });

  /** `namesAccounts`, the account key, makes the install one that names accounts, as a PSK entered since account records does. */
  constructor(relay: Partial<RelayState> = {}, namesAccounts?: CryptoKey) {
    super({
      url: "ws://127.0.0.1:1/app",
      token: "unused",
      key,
      ...(namesAccounts === undefined ? {} : { accountKey: namesAccounts }),
    });
    this.relay = { ...LEADING_RELAY, ...relay };
  }

  override metrics(deviceId: string, request: MetricsRequest): Promise<MetricsReply | null> {
    this.metricsAsks.push({ deviceId, request });
    return this.onMetrics(request);
  }

  override archiveMetrics(request: ArchiveMetricsRequest): Promise<MetricsReply | null> {
    this.archiveMetricsAsks.push(request);
    return this.onArchiveMetrics(request);
  }

  override archiveTasks(request: ArchiveTasksRequest): Promise<ArchiveTasksReply | null> {
    this.archiveTaskAsks.push(request);
    return this.onArchiveTasks(request);
  }

  /** Every `sessions` read, by machine; answered as a failure, which the store keeps as "unknown". */
  readonly sessionAsks: string[] = [];

  override async request<T>(deviceId: string, op: RequestOp, _payload: unknown): Promise<T | ErrorResponse> {
    if (op === "sessions") this.sessionAsks.push(deviceId);
    return { ok: false, code: "internal_error", message: "scripted" };
  }

  override getState = (): RelayState => this.relay;

  override subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  override reconnect(): void {}

  /** The hidden time each tab resume reported. */
  readonly shownAfter: number[] = [];
  /** What a tab resume's probe finds: by default the socket answered. */
  onShown: () => Promise<ResumeOutcome> = async () => "live";

  override reconnectIfStale(hiddenMs: number): Promise<ResumeOutcome> {
    this.shownAfter.push(hiddenMs);
    return this.onShown();
  }

  emit(next: Partial<RelayState>): void {
    this.relay = { ...this.relay, ...next };
    for (const listener of this.listeners) listener();
  }

  override routePreview(request: TaskRequest): Promise<RoutePreviewReply | null> {
    this.previews.push(request);
    return this.onPreview();
  }

  override createTask(task: Task): Promise<TaskCreated | StoreRefusal | null> {
    this.creates.push(task);
    return this.onCreate(task);
  }

  /** Every upload's plaintext, in order: a retry shows only the files that hadn't stored. */
  readonly uploads: Uint8Array[] = [];
  /** Each upload's options, in the same order: the store's abort signal and progress callback. */
  readonly uploadOpts: UploadOptions[] = [];
  onUpload: (bytes: Uint8Array, opts: UploadOptions) => Promise<AttachmentUploaded | AttachmentRefusal> = async () => ({
    ok: true,
    id: crypto.randomUUID(),
    hash: "h".repeat(43),
  });

  override uploadAttachment(
    bytes: Uint8Array<ArrayBuffer>,
    opts: UploadOptions = {},
  ): Promise<AttachmentUploaded | AttachmentRefusal> {
    this.uploads.push(bytes);
    this.uploadOpts.push(opts);
    return this.onUpload(bytes, opts);
  }

  override archiveStatus(): Promise<ArchiveStatusReply | null> {
    this.archiveAsks += 1;
    return this.onArchiveStatus();
  }

  override queue(request: QueueRequest = {}): Promise<QueueReply | null> {
    this.queueRequests.push(request);
    return this.onQueue(request);
  }

  override discard(request: DiscardRequest): Promise<DiscardReply | null> {
    this.discards.push(request);
    return this.onDiscard(request);
  }

  override getTask(taskId: string): Promise<TaskLookup | StoreRefusal | null> {
    this.getTasks.push(taskId);
    return this.onGetTask(taskId);
  }

  override cancel(taskId: string): Promise<TaskReply | null> {
    return this.onCancel(taskId);
  }

  override markDone(taskId: string): Promise<TaskReply | null> {
    return this.onMarkDone(taskId);
  }

  readonly amends: AmendRequest[] = [];
  onAmend: (request: AmendRequest) => Promise<TaskReply | null> = async (request) => ({
    task: { ...QUEUED, id: request.taskId },
  });

  override amend(request: AmendRequest): Promise<TaskReply | null> {
    this.amends.push(request);
    return this.onAmend(request);
  }

  override runNow(taskId: string): Promise<TaskReply | null> {
    this.runNows.push(taskId);
    return this.onRunNow(taskId);
  }

  override pass(taskId: string): Promise<PassReply | null> {
    this.passes.push(taskId);
    return this.onPass(taskId);
  }

  override pause(request: PauseRequest): Promise<PauseReply | null> {
    return this.onPause(request);
  }

  override resume(request: ResumeRequest = {}): Promise<PauseReply | null> {
    return this.onResume(request);
  }

  override setLimits(request: SetLimitsRequest): Promise<SetLimitsReply | null> {
    this.limitRequests.push(request);
    return this.onSetLimits(request);
  }

  override onQueueChanged(listener: (change: QueueChanged) => void): () => void {
    this.nudgeListeners.add(listener);
    return () => this.nudgeListeners.delete(listener);
  }

  nudge(change: QueueChanged): void {
    for (const listener of this.nudgeListeners) listener(change);
  }
}

const ORIGIN = "github.com/acme/app";

function autoMachine(deviceId: string, fields: Partial<Machine> = {}): Machine {
  return {
    deviceId,
    name: deviceId,
    platform: "linux",
    repos: [{ name: "app", path: `/r/${deviceId}/app`, defaultBranch: "main", origin: ORIGIN }],
    scannedAt: 1,
    lastSeen: 1,
    connected: true,
    ...fields,
  };
}

const LEADING_RELAY: RelayState = {
  status: "open",
  rejection: null,
  archivist: null,
  machines: [autoMachine("dev-a"), autoMachine("dev-b")],
  registrySize: 2,
  ignored: 0,
  unbound: 0,
  skewed: 0,
  settling: false,
  registrySettled: true,
  fleetQuota: [],
  scheduler: { kind: "ready", deviceId: "dev-a", term: 1 },
};

const DECISION: Decision = { at: 1, chosen: null, candidates: [] };
/** A stored daily 09:00 rule, as a run of a series carries it. */
const DAILY_RULE = {
  start: "2026-12-07T09:00:00",
  timeZone: "Europe/Oslo",
  recurrenceRules: [{ frequency: "daily" }],
} as const;
const QUEUED: Task = {
  id: "t-1",
  spec: { repo: ORIGIN, mode: "worktree", prompt: "fix it" },
  state: "ready",
  createdAt: 1,
};

/**
 * Every timer the store arms, held until the test fires it by delay — the
 * preview's retry and debounce, the follow loop's polls — so nothing here waits
 * on the clock. A host boundary, stubbed as `captureUndoTimer` stubs it.
 */
function captureTimers(): {
  fire: (ms: number) => void;
  armed: (ms: number) => number;
  /** The delays of the timers pending, for one whose delay depends on the clock. */
  delays: () => number[];
  restore: () => void;
} {
  const realSet = globalThis.setTimeout;
  const realClear = globalThis.clearTimeout;
  let next = 1;
  const pending = new Map<number, { readonly ms: number; readonly callback: () => void }>();
  Object.defineProperty(globalThis, "setTimeout", {
    value: (callback: () => void, ms: number) => {
      const id = next++;
      pending.set(id, { ms, callback });
      return id;
    },
    configurable: true,
  });
  Object.defineProperty(globalThis, "clearTimeout", {
    value: (id: number): void => {
      pending.delete(id);
    },
    configurable: true,
  });
  return {
    fire: (ms) => {
      for (const [id, timer] of [...pending]) {
        if (timer.ms !== ms) continue;
        pending.delete(id);
        timer.callback();
      }
    },
    armed: (ms) => [...pending.values()].filter((timer) => timer.ms === ms).length,
    delays: () => [...pending.values()].map((timer) => timer.ms),
    restore: () => {
      Object.defineProperty(globalThis, "setTimeout", { value: realSet, configurable: true });
      Object.defineProperty(globalThis, "clearTimeout", { value: realClear, configurable: true });
    },
  };
}

/** Lets the scripted replies' promise chains run, until `ready` holds. */
async function until(ready: () => boolean, what: string): Promise<void> {
  for (let turn = 0; turn < 100; turn += 1) {
    if (ready()) return;
    // oxlint-disable-next-line no-await-in-loop -- a poll over microtasks
    await Promise.resolve();
  }
  throw new Error(`never: ${what}`);
}

/** The Work screen's list as read, or none. */
function queueTasks(store: Store): readonly Task[] {
  const view = store.getState().queueView;
  return view?.kind === "ok" ? view.tasks : [];
}

/** Lets pending microtasks run, before an assertion that nothing more happened. */
async function drain(): Promise<void> {
  for (let turn = 0; turn < 100; turn += 1) {
    // oxlint-disable-next-line no-await-in-loop -- as above
    await Promise.resolve();
  }
}

/** The one task a test's store put, which the client double kept. */
function firstCreate(client: ScriptedClient): Task {
  const task = client.creates[0];
  if (task === undefined) throw new Error("nothing created");
  return task;
}

/** A queued verdict on screen and the same task as a row on the open Work screen. */
async function followedAndListed(client: ScriptedClient): Promise<{ store: Store; created: Task }> {
  const store = new Store(client, { ...DEFAULT_FORM, prompt: "fix it" });
  await store.spawn();
  const created = firstCreate(client);
  client.onQueue = async () => ({ tasks: [created], holds: [], at: 1 });
  store.openWork();
  await until(() => store.getState().queueView?.kind === "ok", "the queue read");
  return { store, created };
}

function listsRow(store: Store, taskId: string): boolean {
  const view = store.getState().queueView;
  return view?.kind === "ok" && view.tasks.some((t) => t.id === taskId);
}

function queuedState(store: Store): string | undefined {
  const verdict = store.getState().verdict;
  return verdict?.kind === "queued" ? verdict.task.state : undefined;
}

function followEnd(store: Store): unknown {
  const verdict = store.getState().verdict;
  return verdict?.kind === "queued" ? verdict.follow : undefined;
}

describe("the autonomy level", () => {
  let timers: ReturnType<typeof captureTimers>;

  beforeEach(() => {
    timers = captureTimers();
  });

  afterEach(() => timers.restore());

  async function queuedAt(level: AutonomyLevel | null): Promise<{ store: Store; task: Task }> {
    const client = new ScriptedClient();
    const store = new Store(client, { ...DEFAULT_FORM, prompt: "fix it" });
    if (level !== null) store.setAutonomy(level);
    await store.spawn();
    return { store, task: firstCreate(client) };
  }

  test("checkpoint, the default, writes neither field: the record is what it was before levels", async () => {
    for (const level of [null, "checkpoint"] as const) {
      // oxlint-disable-next-line no-await-in-loop -- one store per level, in turn
      const { task } = await queuedAt(level);
      expect(task.spec).not.toHaveProperty("autonomy");
      expect(task.spec).not.toHaveProperty("plan");
    }
  });

  test("steer travels with plan: true, so an older leader still dispatches plan mode", async () => {
    const { task } = await queuedAt("steer");
    expect(task.spec).toMatchObject({ autonomy: "steer", plan: true });
  });

  test("auto is written alone", async () => {
    const { task } = await queuedAt("auto");
    expect(task.spec.autonomy).toBe("auto");
    expect(task.spec).not.toHaveProperty("plan");
  });

  test("is never on the persisted form, and goes back to checkpoint once a task is queued", async () => {
    const { store } = await queuedAt("auto");
    expect(store.getState().autonomy).toBe("checkpoint");
    expect(store.getState().form).not.toHaveProperty("autonomy");
  });

  test("goes back to checkpoint when a task is held too", async () => {
    const client = new ScriptedClient({ status: "retrying", registrySettled: false });
    const store = new Store(client, { ...DEFAULT_FORM, prompt: "fix it" });
    store.attach();
    store.setAutonomy("steer");
    await store.spawn();
    expect(store.getState().held[0]?.task.spec).toMatchObject({ autonomy: "steer", plan: true });
    expect(store.getState().autonomy).toBe("checkpoint");
  });

  test("a refused submit keeps the level for the next try", async () => {
    const client = new ScriptedClient();
    client.onCreate = async () => ({ ok: false, code: "store_full", message: "full" });
    const store = new Store(client, { ...DEFAULT_FORM, prompt: "fix it" });
    store.setAutonomy("auto");
    await store.spawn();
    expect(store.getState().verdict?.kind).toBe("unqueued");
    expect(store.getState().autonomy).toBe("auto");
  });
});

describe("holding a task while the relay is down", () => {
  let timers: ReturnType<typeof captureTimers>;

  beforeEach(() => {
    // The follow loop a landed task starts polls on timers; held here so nothing runs on the clock.
    timers = captureTimers();
  });

  afterEach(() => timers.restore());

  /** A socket that dropped after its registry: the machines are still known. */
  const DOWN: Partial<RelayState> = { status: "retrying", registrySettled: false };

  function attached(client: ScriptedClient, held: readonly HeldTask[] = []): Store {
    const store = new Store(client, { ...DEFAULT_FORM, prompt: "fix it" }, held);
    store.attach();
    return store;
  }

  function reconnect(client: ScriptedClient): void {
    client.emit({ status: "retrying", registrySettled: false });
    client.emit({ status: "open", registrySettled: true });
  }

  function heldTask(store: Store, index = 0): Task {
    const entry = store.getState().held[index];
    if (entry === undefined) throw new Error(`nothing held at ${index}`);
    return entry.task;
  }

  test("is kept on the phone with the form cleared, and nothing is sent", async () => {
    const client = new ScriptedClient(DOWN);
    const store = attached(client);
    await store.spawn();

    const task = heldTask(store);
    expect(client.creates).toEqual([]);
    expect(task.spec.prompt).toBe("fix it");
    expect(store.getState().verdict).toEqual({ kind: "held", task });
    expect(store.getState().form.prompt).toBe("");
  });

  test("is sent once the next registry settles, and its verdict follows it as queued", async () => {
    const client = new ScriptedClient(DOWN);
    const store = attached(client);
    await store.spawn();
    const task = heldTask(store);

    // Open is not enough: the leader's capabilities come with the registry.
    client.emit({ status: "open", registrySettled: false });
    await drain();
    expect(client.creates).toEqual([]);

    client.emit({ registrySettled: true });
    await until(() => store.getState().held.length === 0, "the held task sent");
    expect(client.creates).toEqual([task]);
    expect(store.getState().verdict).toEqual({ kind: "queued", task });
  });

  test("with no registry seen yet, nothing is held", async () => {
    const client = new ScriptedClient({ ...DOWN, machines: [], registrySize: 0 });
    const store = attached(client);
    await store.spawn();

    expect(store.getState().held).toEqual([]);
    expect(store.getState().verdict).toBeNull();
    expect(store.getState().form.prompt).toBe("fix it");
  });

  // The id is minted at the tap, so the resend is the same create, and `landedEarlier` means it is stored.
  test("a send whose answer never came stays held, is not resent on that socket, and goes again on the next", async () => {
    const client = new ScriptedClient(DOWN);
    const store = attached(client);
    await store.spawn();
    const { id } = heldTask(store);
    client.onCreate = async () => {
      throw new RequestFailure("timeout", "the relay did not answer");
    };

    client.emit({ status: "open", registrySettled: true });
    await until(() => client.creates.length === 1 && store.getState().held[0]?.sending === false, "the first send");
    expect(store.getState().held[0]?.failure).toBeNull();

    // Any later relay change on the same socket, a status beat say, sends nothing.
    client.emit({ fleetQuota: [] });
    await drain();
    expect(client.creates).toHaveLength(1);

    client.onCreate = async () => ({ ok: true, landedEarlier: true });
    reconnect(client);
    await until(() => store.getState().held.length === 0, "the resend");
    expect(client.creates.map((task) => task.id)).toEqual([id, id]);
  });

  test("a refused send fails it in place with the reason, and a retry sends it again", async () => {
    const client = new ScriptedClient(DOWN);
    const store = attached(client);
    await store.spawn();
    client.onCreate = async () => ({ ok: false, code: "rate_limited" });

    client.emit({ status: "open", registrySettled: true });
    await until(() => store.getState().held[0]?.failure !== null, "the refusal");
    const verdict = store.getState().verdict;
    expect(verdict?.kind === "unqueued" && verdict.message.includes("kept on this phone")).toBe(true);

    // A failed one is not sent again by itself, not even on a new socket.
    reconnect(client);
    await drain();
    expect(client.creates).toHaveLength(1);

    client.onCreate = async () => ({ ok: true, landedEarlier: false });
    store.retryHeld(heldTask(store).id);
    await until(() => store.getState().held.length === 0, "the retried send");
    expect(client.creates).toHaveLength(2);
  });

  test("one that settles on a done report is checked against the leader when sent, not when held", async () => {
    const client = new ScriptedClient(DOWN);
    const store = new Store(client, { ...DEFAULT_FORM, prompt: "fix it", until: "reported" });
    store.attach();
    await store.spawn();
    expect(store.getState().held).toHaveLength(1);

    // dev-a leads without advertising `reportedDone`.
    client.emit({ status: "open", registrySettled: true });
    await until(() => store.getState().held[0]?.failure !== null, "the send-time check");
    expect(store.getState().held[0]?.failure).toContain("doesn't take tasks that settle on a done report");
    expect(client.creates).toEqual([]);

    client.emit({
      machines: [autoMachine("dev-a", { capabilities: [CAPABILITIES.reportedDone] }), autoMachine("dev-b")],
    });
    store.retryHeld(heldTask(store).id);
    await until(() => store.getState().held.length === 0, "the send once the leader takes it");
    expect(client.creates[0]?.spec.until).toBe("reported");
  });

  // An asleep or not-yet-verified leader says nothing about what it takes: failing then would need a manual retry.
  test("one needing the leader waits, unfailed, for a verified one, and others go past it", async () => {
    const client = new ScriptedClient(DOWN);
    const store = new Store(client, { ...DEFAULT_FORM, prompt: "fix it", until: "reported" });
    store.attach();
    await store.spawn();
    store.setPrompt("plain");
    store.setUntil("merged");
    await store.spawn();
    const [reported, plain] = [heldTask(store, 0), heldTask(store, 1)];

    const leader = client.getState().scheduler;
    client.emit({
      status: "open",
      registrySettled: true,
      scheduler: { kind: "none" },
      machines: [autoMachine("dev-a", { capabilities: [CAPABILITIES.reportedDone] }), autoMachine("dev-b")],
    });
    await until(() => client.creates.length === 1, "the plain task sent");
    await drain();
    expect(client.creates).toEqual([plain]);
    expect(store.getState().held).toEqual([{ task: reported, files: [], failure: null, sending: false }]);
    expect(deriveView(store.getState(), 0).held[0]?.status).toBe("Waiting for the scheduler's leader");

    client.emit({ scheduler: leader });
    await until(() => store.getState().held.length === 0, "the send once a leader is verified");
    expect(client.creates).toEqual([plain, reported]);
  });

  // Holding rides out a dropped connection; a task left far longer is no longer what anyone wants.
  test("one held past the age limit, failed or waiting, is dropped unsent and named until dismissed", async () => {
    const client = new ScriptedClient(DOWN);
    const old = Date.now() - HELD_MAX_AGE_MS - 1;
    const stale = { ...QUEUED, id: "t-stale", state: "queued" as const, createdAt: old };
    const failed = {
      ...QUEUED,
      id: "t-failed",
      state: "queued" as const,
      createdAt: old,
      spec: { ...QUEUED.spec, prompt: "the refused one" },
    };
    const store = attached(client, [
      { task: stale, files: [], failure: null, sending: false },
      { task: failed, files: [], failure: "Refused.", sending: false },
    ]);
    expect(store.getState().held).toEqual([]);
    expect(deriveView(store.getState(), 0).heldDropped).toBe(
      "Dropped 2 tasks held over a day: fix it, the refused one",
    );

    await store.spawn();
    const fresh = heldTask(store);
    client.emit({ status: "open", registrySettled: true });
    await until(() => store.getState().held.length === 0, "the held list emptied");
    expect(client.creates).toEqual([fresh]);

    store.dismissHeldDropped();
    expect(deriveView(store.getState(), 0).heldDropped).toBeNull();
  });

  test("a list another tab wrote replaces this one's, keeping a send that is out", async () => {
    const client = new ScriptedClient(DOWN);
    const store = attached(client);
    await store.spawn();
    const mine = heldTask(store);
    client.onCreate = () => new Promise(() => {});
    client.emit({ status: "open", registrySettled: true });
    await until(() => store.getState().held[0]?.sending === true, "the send out");

    const theirs = { ...QUEUED, id: "t-theirs", state: "queued" as const, createdAt: Date.now() };
    store.adoptHeld([{ task: theirs, files: [], failure: null, sending: false }]);
    // Oldest first, wherever each came from: `mine` was held before `theirs` was made.
    expect(store.getState().held).toEqual([
      { task: mine, files: [], failure: null, sending: true },
      { task: theirs, files: [], failure: null, sending: false },
    ]);
  });

  // This tab can't tell a discard from another tab's send or an age-out, so it claims none of them.
  test("its held verdict closes once the task leaves without landing here, whatever took it", async () => {
    const fake = fakeHistory();
    try {
      const client = new ScriptedClient(DOWN);
      const store = attached(client);
      await store.spawn();
      expect(store.getState().verdict?.kind).toBe("held");
      store.discardHeld(heldTask(store).id);
      fake.settle(store);
      expect(store.getState().verdict).toBeNull();

      store.setPrompt("again");
      await store.spawn();
      expect(store.getState().verdict?.kind).toBe("held");
      store.adoptHeld([]);
      fake.settle(store);
      expect(store.getState().verdict).toBeNull();
      expect(fake.index()).toBe(0);
    } finally {
      fake.restore();
    }
  });

  // Holding would say "not connected" a moment before sending anyway.
  test("a tap while a re-dial settles waits as Queuing…, then queues if it reconnected", async () => {
    const client = new ScriptedClient({ status: "connecting", settling: true, registrySettled: false });
    const store = attached(client);
    const tap = store.spawn();
    await drain();
    expect(store.getState().held).toEqual([]);
    expect(deriveView(store.getState(), 0).button).toMatchObject({ label: "Queuing…", busy: true });

    client.emit({ status: "open", settling: false, registrySettled: false });
    await drain();
    expect(client.creates).toEqual([]);
    client.emit({ registrySettled: true });
    await tap;
    expect(client.creates.map((task) => task.spec.prompt)).toEqual(["fix it"]);
    expect(store.getState().held).toEqual([]);
    expect(store.getState().verdict?.kind).toBe("queued");
  });

  test("a tap while a re-dial settles is held once the settle window ends without a socket", async () => {
    const client = new ScriptedClient({ status: "connecting", settling: true, registrySettled: false });
    const store = attached(client);
    const tap = store.spawn();
    await drain();
    client.emit({ status: "retrying", settling: false });
    await tap;
    expect(client.creates).toEqual([]);
    expect(store.getState().held).toHaveLength(1);
    expect(store.getState().verdict?.kind).toBe("held");
  });

  test("an unchanged list from another tab notifies nothing", async () => {
    const client = new ScriptedClient(DOWN);
    const store = attached(client);
    await store.spawn();
    const before = store.getState().held;
    let notified = 0;
    store.subscribe(() => notified++);
    store.adoptHeld(before.map((entry) => ({ ...entry })));
    expect(store.getState().held).toBe(before);
    expect(notified).toBe(0);
  });

  // The writer may have held it on a dead socket of its own; this tab's socket is up and sends it.
  test("a task adopted from another tab is sent while this one is connected", async () => {
    const client = new ScriptedClient(DOWN);
    const store = attached(client);
    client.emit({ status: "open", registrySettled: true });
    await drain();

    const theirs = { ...QUEUED, id: "t-theirs", state: "queued" as const, createdAt: Date.now() };
    store.adoptHeld([{ task: theirs, files: [], failure: null, sending: false }]);
    await until(() => store.getState().held.length === 0, "the adopted task sent");
    expect(client.creates).toEqual([theirs]);
  });

  // A run-now sent whenever the app next reconnects would skip the caps at a moment nobody chose.
  test("Start now with the relay down is a plain queue", async () => {
    const client = new ScriptedClient(DOWN);
    const store = attached(client);
    await store.startNow();
    client.emit({ status: "open", registrySettled: true });
    await until(() => store.getState().held.length === 0, "the held task sent");
    await drain();
    expect(client.runNows).toEqual([]);
  });

  test("go out oldest first, one at a time", async () => {
    const client = new ScriptedClient(DOWN);
    const store = attached(client);
    await store.spawn();
    store.setPrompt("and the next");
    await store.spawn();
    const [first, second] = [heldTask(store, 0), heldTask(store, 1)];

    let answer: (reply: TaskCreated) => void = () => {};
    client.onCreate = () =>
      new Promise((resolve) => {
        answer = resolve;
      });
    client.emit({ status: "open", registrySettled: true });
    await until(() => client.creates.length === 1, "the first send");
    await drain();
    expect(client.creates).toEqual([first]);

    answer({ ok: true, landedEarlier: false });
    await until(() => client.creates.length === 2, "the second send");
    expect(client.creates).toEqual([first, second]);
  });

  test("past the cap another is refused; discard frees a slot, but never takes back one being sent", async () => {
    const client = new ScriptedClient(DOWN);
    const held = Array.from({ length: HELD_MAX }, (_, i) => ({
      task: { ...QUEUED, id: `t-held-${i}`, state: "queued" as const, createdAt: Date.now() },
      files: [],
      failure: null,
      sending: false,
    }));
    const store = attached(client, held);
    await store.spawn();
    expect(store.getState().held).toHaveLength(HELD_MAX);
    expect(store.getState().verdict).toMatchObject({ kind: "unqueued", mayHaveLanded: false });
    expect(store.getState().form.prompt).toBe("fix it");

    store.discardHeld("t-held-9");
    expect(store.getState().held).toHaveLength(HELD_MAX - 1);

    client.onCreate = () => new Promise(() => {});
    client.emit({ status: "open", registrySettled: true });
    await until(() => store.getState().held[0]?.sending === true, "the first send out");
    store.discardHeld("t-held-0");
    expect(store.getState().held[0]?.task.id).toBe("t-held-0");
  });
});

describe("auto's error paths", () => {
  let timers: ReturnType<typeof captureTimers>;

  beforeEach(() => {
    timers = captureTimers();
  });

  afterEach(() => timers.restore());

  test("a preview answered not_ready keeps loading and asks again, then shows the decision", async () => {
    const client = new ScriptedClient();
    client.onPreview = async () => ({ ok: false, code: "not_ready", message: "taking over" });
    const store = new Store(client);
    store.pickMachine(null);
    await until(() => timers.armed(PREVIEW_RETRY_MS) === 1, "the retry armed");
    expect(store.getState().preview).toMatchObject({ kind: "loading" });

    client.onPreview = async () => ({ decision: DECISION });
    timers.fire(PREVIEW_RETRY_MS);
    await until(() => store.getState().preview?.kind === "ok", "the decision shown");
    expect(client.previews).toHaveLength(2);
  });

  test("a preview that answers after a machine was picked is dropped", async () => {
    const client = new ScriptedClient();
    const late = Promise.withResolvers<RoutePreviewReply | null>();
    client.onPreview = () => late.promise;
    const store = new Store(client);
    store.pickMachine(null);
    store.pickMachine("dev-b");
    late.resolve({ decision: DECISION });
    await drain();
    expect(store.getState().preview).toBeNull();
    expect(store.getState().form.machine).toBe("dev-b");
  });

  test("a re-ask keeps the last decision on screen until its answer lands", async () => {
    const client = new ScriptedClient();
    client.onPreview = async () => ({ decision: DECISION });
    const store = new Store(client);
    store.pickMachine(null);
    await until(() => store.getState().preview?.kind === "ok", "the first preview");

    const late = Promise.withResolvers<RoutePreviewReply | null>();
    client.onPreview = () => late.promise;
    void store.refreshPreview();
    expect(store.getState().preview).toMatchObject({ kind: "loading", previous: DECISION });

    late.resolve({ ok: false, code: "not_leader", message: "moved" });
    await until(() => store.getState().preview?.kind === "failed", "the answer replaces it");
  });

  test("the preview coming into view asks again under the last decision; one already out answers it", async () => {
    const client = new ScriptedClient();
    client.onPreview = async () => ({ decision: DECISION });
    const store = new Store(client);
    store.pickMachine(null);
    await until(() => store.getState().preview?.kind === "ok", "the first preview");
    expect(client.previews).toHaveLength(1);

    const late = Promise.withResolvers<RoutePreviewReply | null>();
    client.onPreview = () => late.promise;
    store.previewLooked();
    expect(client.previews).toHaveLength(2);
    // The menu shows the last answer dimmed, so it neither collapses nor says nothing while asking.
    expect(store.getState().preview).toMatchObject({ kind: "loading", previous: DECISION });
    store.previewLooked();
    expect(client.previews).toHaveLength(2);

    const fresh = { ...DECISION, at: DECISION.at + 60_000 };
    late.resolve({ decision: fresh });
    await until(() => store.getState().preview?.kind === "ok", "the fresh answer");
    expect(store.getState().preview).toMatchObject({ kind: "ok", decision: fresh });

    // With a machine picked there is no preview to refresh.
    store.pickMachine("dev-b");
    store.previewLooked();
    expect(client.previews).toHaveLength(2);
  });

  test("a presence or repo change asks the preview again once its burst settles; a status beat does not", async () => {
    const client = new ScriptedClient();
    const store = new Store(client, { ...DEFAULT_FORM });
    const detach = store.attach();
    await until(() => store.getState().preview?.kind === "ok", "the first preview");
    expect(client.previews).toHaveLength(1);

    // Same presence and repos: nothing to ask.
    client.emit({ machines: client.relay.machines.map((m) => ({ ...m, lastSeen: 2 })) });
    expect(timers.armed(PREVIEW_DEBOUNCE_MS)).toBe(0);

    client.emit({ machines: [autoMachine("dev-a"), autoMachine("dev-b", { connected: false })] });
    client.emit({ machines: [autoMachine("dev-a")] });
    expect(timers.armed(PREVIEW_DEBOUNCE_MS)).toBe(1);
    timers.fire(PREVIEW_DEBOUNCE_MS);
    await until(() => client.previews.length === 2, "the second preview");
    detach();
  });

  test("a create that times out keeps the prompt, says it may have queued, and a retry re-puts the same task", async () => {
    const client = new ScriptedClient();
    client.onCreate = async () => {
      throw new RequestFailure("timeout", "store-put timed out after 10000ms", "relay");
    };
    const store = new Store(client, { ...DEFAULT_FORM, prompt: "fix it" });
    await store.spawn();
    const verdict = store.getState().verdict;
    expect(verdict).toMatchObject({ kind: "unqueued", mayHaveLanded: true, retry: { id: client.creates[0]?.id } });
    expect(store.getState().form.prompt).toBe("fix it");
    expect(verdict?.kind === "unqueued" && verdict.message).toBe("The relay did not answer in time.");

    // The store had it after all: the same id answers version_conflict, which the client reports as queued.
    client.onCreate = async () => ({ ok: true, landedEarlier: true });
    if (verdict?.kind !== "unqueued") throw new Error("expected unqueued");
    await store.retryEnqueue(verdict);
    expect(client.creates).toHaveLength(2);
    expect(client.creates[1]).toBe(client.creates[0]);
    expect(store.getState().verdict).toMatchObject({ kind: "queued", task: { id: client.creates[0]?.id } });
    expect(store.getState().form.prompt).toBe("");
  });

  // A dismissal's back is delivered later, so a retry that went back would close whichever verdict had landed by then.
  test("a retry's verdict survives the history the failed one left", async () => {
    const fake = fakeHistory();
    try {
      const client = new ScriptedClient();
      client.onCreate = async () => {
        throw new RequestFailure("timeout", "store-put timed out after 10000ms", "relay");
      };
      const store = new Store(client, { ...DEFAULT_FORM, prompt: "fix it" });
      await store.spawn();
      const failed = store.getState().verdict;
      if (failed?.kind !== "unqueued") throw new Error("expected unqueued");
      fake.settle(store);

      store.retrySpawn(failed);
      await until(() => client.creates.length === 2, "the retry put");
      await until(() => store.getState().verdict?.kind === "unqueued", "the retried verdict shown");
      fake.settle(store);

      expect(store.getState().verdict).toMatchObject({ kind: "unqueued", mayHaveLanded: true });
      // The retried verdict took over the failed one's entry: one layer, one back.
      expect(fake.entries()).toHaveLength(2);
      store.dismissLayer();
      fake.settle(store);
      expect(store.getState().verdict).toBeNull();
      expect(fake.index()).toBe(0);
    } finally {
      fake.restore();
    }
  });

  test("a create that never left is not queued; one dropped after the send may be; both can be retried", async () => {
    for (const [reason, mayHaveLanded] of [
      ["disconnected", false],
      ["dropped", true],
    ] as const) {
      const client = new ScriptedClient();
      client.onCreate = async () => {
        throw new RequestFailure(reason, "the relay socket closed", "relay");
      };
      const store = new Store(client, { ...DEFAULT_FORM, prompt: "fix it" });
      // oxlint-disable-next-line no-await-in-loop -- one store each
      await store.spawn();
      expect(store.getState().verdict).toMatchObject({ kind: "unqueued", mayHaveLanded, retry: expect.anything() });
    }
  });

  test("a create whose answer was lost says once, in closed sentences, that it may have queued", async () => {
    for (const [reason, message] of [
      ["timeout", "store-put timed out after 10000ms"],
      ["dropped", "the relay socket was replaced"],
    ] as const) {
      const client = new ScriptedClient();
      client.onCreate = async () => {
        throw new RequestFailure(reason, message, "relay");
      };
      const store = new Store(client, { ...DEFAULT_FORM, prompt: "fix it" });
      // oxlint-disable-next-line no-await-in-loop -- one store each
      await store.spawn();
      const verdict = store.getState().verdict;
      if (verdict === null) throw new Error("no verdict");
      const { body } = describeVerdict(verdict, [], {}, 0, null);
      expect(body.match(/may have/gu)).toHaveLength(1);
      expect(body).not.toContain("store-put");
      expect(body).toMatch(/^[A-Z].*\.$/u);
      // A sentence that runs into the next one unclosed: "…anyway It may…".
      expect(body).not.toMatch(/[a-z] [A-Z]/u);
    }
  });

  test("a store refusal is worded without 'may have queued'; only a full store or a busy minute offers a retry", async () => {
    for (const [code, retry] of [
      ["store_full", true],
      ["rate_limited", true],
      ["too_large", false],
      ["invalid_request", false],
    ] as const) {
      const client = new ScriptedClient();
      client.onCreate = async () => ({ ok: false, code });
      const store = new Store(client, { ...DEFAULT_FORM, prompt: "fix it" });
      // oxlint-disable-next-line no-await-in-loop -- one store each
      await store.spawn();
      const verdict = store.getState().verdict;
      expect(verdict).toMatchObject({ kind: "unqueued", mayHaveLanded: false });
      expect(verdict !== null && "retry" in verdict).toBe(retry);
      expect(store.getState().form.prompt).toBe("fix it");
    }
  });

  test("a full store names the unreadable records the last queue read listed; with none it reads as before", async () => {
    for (const [count, says] of [
      [3, "3 of its records cannot be read"],
      [0, "prunes finished tasks"],
    ] as const) {
      const client = new ScriptedClient();
      const listed = Array.from({ length: count }, (_, i) => ({ taskId: `j-${i}`, version: 1, reason: "unopenable" }));
      client.onQueue = async () => ({ tasks: [], holds: [], unreadable: listed, at: 1 });
      client.onCreate = async () => ({ ok: false, code: "store_full" });
      const store = new Store(client, { ...DEFAULT_FORM, prompt: "fix it" });
      // oxlint-disable-next-line no-await-in-loop -- one store each
      await store.refreshQueue();
      // oxlint-disable-next-line no-await-in-loop -- as above
      await store.spawn();
      const verdict = store.getState().verdict;
      expect(verdict).toMatchObject({ kind: "unqueued", mayHaveLanded: false, retry: expect.anything() });
      const message = verdict?.kind === "unqueued" ? verdict.message : "";
      expect(message).toContain(says);
      expect(message.endsWith("Clear them on the Work screen, then try again.")).toBe(count > 0);
    }
  });

  test("a store answer this build cannot read may have landed, and can be re-put", async () => {
    const client = new ScriptedClient();
    client.onCreate = async () => null;
    const store = new Store(client, { ...DEFAULT_FORM, prompt: "fix it" });
    await store.spawn();
    expect(store.getState().verdict).toMatchObject({ kind: "unqueued", mayHaveLanded: true, retry: expect.anything() });
  });

  test("a created task becomes the queued verdict as the app's own copy, and the prompt clears", async () => {
    const client = new ScriptedClient();
    const store = new Store(client, { ...DEFAULT_FORM, prompt: "fix it" });
    await store.spawn();
    const created = firstCreate(client);
    expect(created).toMatchObject({ state: "queued", spec: { repo: ORIGIN, prompt: "fix it" } });
    expect(store.getState().verdict).toEqual({ kind: "queued", task: created });
    expect(store.getState().form.prompt).toBe("");
    expect(timers.armed(QUEUE_POLL_MS)).toBe(1);
  });

  test("following stops once the task is running", async () => {
    const client = new ScriptedClient();
    const store = new Store(client, { ...DEFAULT_FORM, prompt: "fix it" });
    await store.spawn();
    const created = firstCreate(client);
    expect(store.getState().verdict).toMatchObject({ kind: "queued", task: { state: "queued" } });

    const running: Task = { ...created, state: "running" };
    client.onQueue = async () => ({ tasks: [running], at: 2 });
    timers.fire(QUEUE_POLL_MS);
    await until(() => {
      const verdict = store.getState().verdict;
      return verdict?.kind === "queued" && verdict.task.state === "running";
    }, "the running task shown");
    await drain();
    expect(store.getState().verdict).toEqual({ kind: "queued", task: running });
    expect(timers.armed(QUEUE_POLL_MS)).toBe(0);
    // The read asked for this task only.
    expect(client.queueRequests.at(-1)).toEqual({ tasks: [created.id] });
  });

  test("following stops and says so when the leader refuses the read", async () => {
    const client = new ScriptedClient();
    const store = new Store(client, { ...DEFAULT_FORM, prompt: "fix it" });
    await store.spawn();
    client.onQueue = async () => ({ ok: false, code: "invalid_request", message: "?" });
    timers.fire(QUEUE_POLL_MS);
    await until(() => followEnd(store) !== undefined, "following to stop");
    expect(store.getState().verdict).toMatchObject({ kind: "queued", follow: { kind: "refused" } });
    expect(timers.armed(QUEUE_POLL_MS)).toBe(0);
  });

  test("a task the leader answers without but the store holds stays on both surfaces, followed under an accurate label", async () => {
    const client = new ScriptedClient();
    const { store, created } = await followedAndListed(client);
    const detach = store.attach();
    await drain();
    client.onQueue = async () => ({ tasks: [], holds: [], at: 2 });

    client.nudge({ at: 2, tasks: [created.id] });
    await until(() => client.getTasks.length >= 2, "both surfaces asked the store");
    await drain();
    expect(listsRow(store, created.id)).toBe(true);
    expect(followEnd(store)).toBeUndefined();

    // Answered every time, so out of polls it never claims the scheduler stopped answering.
    const rearmed = (): boolean => timers.armed(QUEUE_POLL_MS) === 1;
    for (let poll = 1; poll < QUEUE_POLLS; poll += 1) {
      timers.fire(QUEUE_POLL_MS);
      // oxlint-disable-next-line no-await-in-loop -- each poll follows the one before
      await until(rearmed, "the next poll armed");
    }
    timers.fire(QUEUE_POLL_MS);
    await until(() => followEnd(store) !== undefined, "following to give up");
    expect(followEnd(store)).toEqual({ kind: "unlisted" });
    const verdict = store.getState().verdict;
    if (verdict === null) throw new Error("no verdict");
    const { body } = describeVerdict(verdict, [], {}, 0, null);
    expect(body).toContain("still in the queue");
    expect(body).not.toContain("stopped answering");
    detach();
  });

  test("a task the leader answers without and the store no longer holds leaves both surfaces", async () => {
    const client = new ScriptedClient();
    const { store, created } = await followedAndListed(client);
    const detach = store.attach();
    await drain();
    client.onQueue = async () => ({ tasks: [], holds: [], at: 2 });
    client.onGetTask = async () => ({ ok: true, task: null });

    client.nudge({ at: 2, tasks: [created.id] });
    await until(() => followEnd(store) !== undefined && !listsRow(store, created.id), "both surfaces to let go");
    expect(followEnd(store)).toEqual({ kind: "gone" });
    // Final on a nudge's read too: the poll waiting behind it is disarmed.
    expect(timers.armed(QUEUE_POLL_MS)).toBe(0);
    const verdict = store.getState().verdict;
    if (verdict === null) throw new Error("no verdict");
    expect(describeVerdict(verdict, [], {}, 0, null).body).toEndWith("no longer in the queue.");
    detach();
  });

  test("a task the leader answers without, when the store cannot say, is a missed poll and keeps its row", async () => {
    const client = new ScriptedClient();
    const { store, created } = await followedAndListed(client);
    client.onQueue = async () => ({ tasks: [], holds: [], at: 2 });
    client.onGetTask = async () => {
      throw new RequestFailure("timeout", "store-get timed out", "relay");
    };
    await store.refreshQueue([created.id], true);
    expect(listsRow(store, created.id)).toBe(true);

    const rearmed = (): boolean => timers.armed(QUEUE_POLL_MS) === 1;
    for (let poll = 1; poll < QUEUE_POLLS; poll += 1) {
      timers.fire(QUEUE_POLL_MS);
      // oxlint-disable-next-line no-await-in-loop -- each poll follows the one before
      await until(rearmed, "the next poll armed");
    }
    timers.fire(QUEUE_POLL_MS);
    await until(() => followEnd(store) !== undefined, "following to give up");
    expect(followEnd(store)).toEqual({ kind: "unanswered" });
  });

  test("missed polls keep what was shown and ask again; out of polls, it says what it last knew may be stale", async () => {
    const client = new ScriptedClient();
    const store = new Store(client, { ...DEFAULT_FORM, prompt: "fix it" });
    await store.spawn();
    const created = firstCreate(client);
    client.onQueue = async () => {
      throw new RequestFailure("timeout", "queue timed out");
    };
    const rearmed = (): boolean => timers.armed(QUEUE_POLL_MS) === 1;
    for (let poll = 1; poll < QUEUE_POLLS; poll += 1) {
      expect(rearmed()).toBe(true);
      timers.fire(QUEUE_POLL_MS);
      // oxlint-disable-next-line no-await-in-loop -- each poll follows the one before
      await until(rearmed, "the next poll armed");
    }
    timers.fire(QUEUE_POLL_MS);
    await until(() => followEnd(store) !== undefined, "following to give up");
    expect(store.getState().verdict).toEqual({ kind: "queued", task: created, follow: { kind: "unanswered" } });
  });

  test("with no leader the task still queues, the follow stops polling without spending a poll, and a leader's arrival reads it at once", async () => {
    const client = new ScriptedClient({ scheduler: { kind: "none" } });
    client.onQueue = async () => {
      throw new RequestFailure("no_leader", "no scheduler is leading");
    };
    const store = new Store(client, { ...DEFAULT_FORM, prompt: "fix it" });
    const detach = store.attach();
    await store.spawn();
    expect(store.getState().verdict).toMatchObject({ kind: "queued" });
    expect(client.creates).toHaveLength(1);

    timers.fire(QUEUE_POLL_MS);
    await until(() => client.queueRequests.length === 1, "the first poll");
    await drain();
    // Nothing would hear another read until a leader leads, so none is armed.
    expect(timers.armed(QUEUE_POLL_MS)).toBe(0);
    expect(followEnd(store)).toBeUndefined();

    const placed: Task = { ...firstCreate(client), state: "ready" };
    client.onQueue = async () => ({ tasks: [placed], at: 3 });
    client.emit({ scheduler: { kind: "ready", deviceId: "dev-a", term: 1 } });
    await until(() => queuedState(store) === "ready", "read once a leader leads");
    // The waiting read spent nothing, nor did the arrival's: the chain re-arms on the whole budget.
    expect(timers.armed(QUEUE_POLL_MS)).toBe(1);
    const rearmed = (): boolean => timers.armed(QUEUE_POLL_MS) === 1;
    for (let poll = 1; poll < QUEUE_POLLS; poll += 1) {
      timers.fire(QUEUE_POLL_MS);
      // oxlint-disable-next-line no-await-in-loop -- each poll follows the one before
      await until(rearmed, "the next poll armed");
    }
    timers.fire(QUEUE_POLL_MS);
    await until(() => followEnd(store) !== undefined, "the budget spent");
    detach();
  });

  test("a leader that verifies while the leaderless read is out keeps the follow polling", async () => {
    const client = new ScriptedClient({ scheduler: { kind: "none" } });
    const store = new Store(client, { ...DEFAULT_FORM, prompt: "fix it" });
    const detach = store.attach();
    await store.spawn();
    client.onQueue = async () => {
      client.emit({ scheduler: { kind: "ready", deviceId: "dev-a", term: 1 } });
      throw new RequestFailure("no_leader", "no scheduler is leading");
    };
    timers.fire(QUEUE_POLL_MS);
    await until(() => timers.armed(QUEUE_POLL_MS) === 1, "the next poll armed");
    detach();
  });

  test("the preview still says there is no leader, though queueing needs none", async () => {
    const client = new ScriptedClient({ scheduler: { kind: "none" } });
    client.onPreview = async () => {
      throw new RequestFailure("no_leader", "no scheduler is leading");
    };
    const store = new Store(client, { ...DEFAULT_FORM });
    store.pickMachine(null);
    await until(() => store.getState().preview?.kind === "failed", "the preview to fail");
    expect(store.getState().preview).toMatchObject({
      kind: "failed",
      message: expect.stringMatching(/no scheduler/iu),
    });
  });

  test("a queue-changed naming the followed task reads it without spending a poll; one naming another does not", async () => {
    const client = new ScriptedClient();
    const store = new Store(client, { ...DEFAULT_FORM, prompt: "fix it" });
    const detach = store.attach();
    await store.spawn();
    const created = firstCreate(client);

    client.nudge({ at: 2, tasks: ["someone-else"] });
    await drain();
    // The queue list may be re-read for the chip; the followed task is not.
    expect(client.queueRequests.filter((r) => r.tasks?.includes(created.id))).toEqual([]);

    const running: Task = { ...created, state: "running" };
    client.onQueue = async () => ({ tasks: [running], at: 3 });
    client.nudge({ at: 3, tasks: [created.id] });
    await until(() => queuedState(store) === "running", "placed");
    expect(client.queueRequests).toContainEqual({ tasks: [created.id] });
    // Settled by the nudge: the poll that was waiting is gone.
    expect(timers.armed(QUEUE_POLL_MS)).toBe(0);
    detach();
  });

  test("a nudge naming the followed task while the tab is hidden is read once it shows on a live socket", async () => {
    const client = new ScriptedClient();
    const store = new Store(client, { ...DEFAULT_FORM, prompt: "fix it" });
    const detach = store.attach();
    await store.spawn();
    const created = firstCreate(client);
    await drain();
    const asked = client.queueRequests.length;
    const running: Task = { ...created, state: "running" };
    client.onQueue = async () => ({ tasks: [running], at: 3 });
    try {
      setVisibility("hidden");
      client.nudge({ at: 3, tasks: [created.id] });
      await drain();
      expect(client.queueRequests).toHaveLength(asked);
    } finally {
      setVisibility("visible");
    }
    await until(() => queuedState(store) === "running", "read on showing");
    detach();
  });

  test("a nudge with no ids reads the followed task too, and spends nothing when the read misses", async () => {
    const client = new ScriptedClient();
    const store = new Store(client, { ...DEFAULT_FORM, prompt: "fix it" });
    const detach = store.attach();
    await store.spawn();
    client.onQueue = async () => {
      throw new RequestFailure("timeout", "queue timed out");
    };
    client.nudge({ at: 2 });
    await until(() => client.queueRequests.length > 1, "the read");
    await drain();
    expect(followEnd(store)).toBeUndefined();
    expect(timers.armed(QUEUE_POLL_MS)).toBe(1);
    detach();
  });

  test("a slow poll answered after a newer read settled the verdict does not walk it back", async () => {
    const client = new ScriptedClient();
    const store = new Store(client, { ...DEFAULT_FORM, prompt: "fix it" });
    const detach = store.attach();
    await store.spawn();
    const created = firstCreate(client);
    await drain();

    const slow = Promise.withResolvers<QueueReply | null>();
    client.onQueue = () => slow.promise;
    timers.fire(QUEUE_POLL_MS);
    await until(() => client.queueRequests.some((r) => r.tasks?.[0] === created.id), "the poll's read");

    const running: Task = { ...created, state: "running" };
    client.onQueue = async () => ({ tasks: [running], at: 3 });
    client.nudge({ at: 3, tasks: [created.id] });
    await until(() => queuedState(store) === "running", "placed");

    slow.resolve({ tasks: [created], at: 2 });
    await drain();
    expect(store.getState().verdict).toEqual({ kind: "queued", task: running });
    // No restarted follow either.
    expect(timers.armed(QUEUE_POLL_MS)).toBe(0);
    detach();
  });

  test("a poll answered after a newer unsettled read is dropped, and its follow carries on", async () => {
    const client = new ScriptedClient();
    const store = new Store(client, { ...DEFAULT_FORM, prompt: "fix it" });
    const detach = store.attach();
    await store.spawn();
    const created = firstCreate(client);
    await drain();

    const slow = Promise.withResolvers<QueueReply | null>();
    client.onQueue = () => slow.promise;
    timers.fire(QUEUE_POLL_MS);
    await until(() => client.queueRequests.some((r) => r.tasks?.[0] === created.id), "the poll's read");

    const ready: Task = { ...created, state: "ready" };
    client.onQueue = async () => ({ tasks: [ready], at: 3 });
    client.nudge({ at: 3, tasks: [created.id] });
    await until(() => queuedState(store) === "ready", "the newer read");

    slow.resolve({ tasks: [created], at: 2 });
    await drain();
    expect(queuedState(store)).toBe("ready");
    expect(timers.armed(QUEUE_POLL_MS)).toBe(1);
    detach();
  });

  test("a leader the relay calls offline while the scheduler reads ready spends polls, so the follow ends", async () => {
    const client = new ScriptedClient();
    client.onQueue = async () => {
      throw new RequestFailure("no_leader", "the relay has no leader to route to");
    };
    const store = new Store(client, { ...DEFAULT_FORM, prompt: "fix it" });
    const detach = store.attach();
    await store.spawn();
    for (let n = 0; n < QUEUE_POLLS; n += 1) {
      timers.fire(QUEUE_POLL_MS);
      // oxlint-disable-next-line no-await-in-loop -- one poll at a time
      await drain();
    }
    expect(followEnd(store)).toBeDefined();
    expect(timers.armed(QUEUE_POLL_MS)).toBe(0);
    detach();
  });

  test("a last poll that finds the leader gone parks the follow rather than ending it", async () => {
    const client = new ScriptedClient();
    client.onQueue = async () => {
      throw new RequestFailure("no_leader", "the relay has no leader to route to");
    };
    const store = new Store(client, { ...DEFAULT_FORM, prompt: "fix it" });
    const detach = store.attach();
    await store.spawn();
    const created = firstCreate(client);
    for (let n = 1; n < QUEUE_POLLS; n += 1) {
      timers.fire(QUEUE_POLL_MS);
      // oxlint-disable-next-line no-await-in-loop -- one poll at a time
      await drain();
    }
    // The leader is lost while the last poll is out: its leaderless answer is no longer the relay's `offline`.
    client.onQueue = async () => {
      client.emit({ scheduler: { kind: "none" } });
      throw new RequestFailure("no_leader", "no scheduler is leading");
    };
    timers.fire(QUEUE_POLL_MS);
    await drain();
    expect(followEnd(store)).toBeUndefined();
    expect(timers.armed(QUEUE_POLL_MS)).toBe(0);

    client.onQueue = async () => ({ tasks: [{ ...created, state: "ready" }], at: 3 });
    client.emit({ scheduler: { kind: "ready", deviceId: "dev-a", term: 1 } });
    await until(() => queuedState(store) === "ready", "the parked last poll read on the leader's arrival");
    detach();
  });

  test("a followed task nudged while hidden with no leader is not read on the leader's arrival once another is followed", async () => {
    const client = new ScriptedClient();
    const store = new Store(client, { ...DEFAULT_FORM, prompt: "fix it" });
    const detach = store.attach();
    await store.spawn();
    const created = firstCreate(client);
    await drain();
    client.emit({ scheduler: { kind: "none" } });
    try {
      setVisibility("hidden");
      client.nudge({ at: 3, tasks: [created.id] });
      await drain();
    } finally {
      setVisibility("visible");
    }
    await drain();

    await store.spawn();
    await drain();
    const followReads = (): number => client.queueRequests.filter((r) => r.tasks !== undefined).length;
    const asked = followReads();
    client.emit({ scheduler: { kind: "ready", deviceId: "dev-a", term: 1 } });
    await drain();
    // The owed read belonged to the first task; the second's chain is on its own timer.
    expect(followReads()).toBe(asked);
    detach();
  });

  test("a leader arriving at a parked follow after a reopen reads the followed task once and re-arms the chain", async () => {
    const client = new ScriptedClient({ scheduler: { kind: "none" } });
    client.onQueue = async () => {
      throw new RequestFailure("no_leader", "no scheduler is leading");
    };
    const store = new Store(client, { ...DEFAULT_FORM, prompt: "fix it" });
    const detach = store.attach();
    await store.spawn();
    const created = firstCreate(client);
    timers.fire(QUEUE_POLL_MS);
    await until(() => client.queueRequests.length === 1, "the leaderless poll");
    await drain();
    expect(timers.armed(QUEUE_POLL_MS)).toBe(0);

    client.onQueue = async () => ({ tasks: [created], at: 3 });
    client.emit({ status: "retrying" });
    client.emit({ status: "open", scheduler: { kind: "ready", deviceId: "dev-a", term: 1 } });
    await until(() => client.queueRequests.length === 2, "the arrival's read");
    await drain();
    expect(client.queueRequests).toHaveLength(2);
    expect(timers.armed(QUEUE_POLL_MS)).toBe(1);
    detach();
  });

  test("a nudge for the followed task shown with no verified leader is read once one verifies", async () => {
    const client = new ScriptedClient();
    const store = new Store(client, { ...DEFAULT_FORM, prompt: "fix it" });
    const detach = store.attach();
    await store.spawn();
    const created = firstCreate(client);
    await drain();
    client.emit({ scheduler: { kind: "none" } });
    const asked = client.queueRequests.length;
    try {
      setVisibility("hidden");
      client.nudge({ at: 3, tasks: [created.id] });
      await drain();
    } finally {
      setVisibility("visible");
    }
    await drain();
    // Refused unsent would have recorded nothing: no read goes out while nobody can answer.
    expect(client.queueRequests).toHaveLength(asked);

    const running: Task = { ...created, state: "running" };
    client.onQueue = async () => ({ tasks: [running], at: 4 });
    client.emit({ scheduler: { kind: "ready", deviceId: "dev-a", term: 1 } });
    await until(() => queuedState(store) === "running", "the nudged task read on the leader's arrival");
    detach();
  });
});

describe("start now", () => {
  let timers: ReturnType<typeof captureTimers>;

  beforeEach(() => {
    timers = captureTimers();
  });

  afterEach(() => timers.restore());

  /** A fleet whose verified leader advertises run-now. */
  function capable(): ScriptedClient {
    return new ScriptedClient({
      machines: [autoMachine("dev-a", { capabilities: [CAPABILITIES.runNow] }), autoMachine("dev-b")],
    });
  }

  const reserved = (task: Task): Task => ({
    ...task,
    state: "reserved",
    reservation: { deviceId: "dev-a", exclave: "default", clone: "app", expiresAt: 9 },
  });

  /** One follow poll answered with `task`, run to the end of its chain. */
  async function poll(client: ScriptedClient, task: Task): Promise<void> {
    client.onQueue = async () => ({ tasks: [task], at: 2 });
    const asked = client.queueRequests.length;
    timers.fire(QUEUE_POLL_MS);
    await until(() => client.queueRequests.length > asked, "the poll");
    await drain();
  }

  test("queues as Queue does, then sends run-now once, on the first read that shows the task ready", async () => {
    const client = capable();
    const store = new Store(client, { ...DEFAULT_FORM, prompt: "fix it" });
    await store.startNow();
    const created = firstCreate(client);
    expect(created).toMatchObject({ state: "queued", spec: { repo: ORIGIN, prompt: "fix it" } });
    expect(store.getState().verdict).toEqual({ kind: "queued", task: created });
    // Not admitted yet: run-now would be refused not_waiting, so nothing goes with the create.
    expect(client.runNows).toEqual([]);

    await poll(client, { ...created, state: "queued" });
    expect(client.runNows).toEqual([]);

    await poll(client, { ...created, state: "ready" });
    expect(client.runNows).toEqual([created.id]);
    await until(() => queuedState(store) === "reserved", "the reply shown");
    expect(store.getState().startNowRefusal).toBeNull();

    await poll(client, { ...created, state: "ready" });
    expect(client.runNows).toEqual([created.id]);
  });

  test("waits through blocked, and is never sent once a pass placed the task on its own", async () => {
    const client = capable();
    const store = new Store(client, { ...DEFAULT_FORM, prompt: "fix it" });
    await store.startNow();
    const created = firstCreate(client);

    await poll(client, { ...created, state: "blocked" });
    await poll(client, reserved(created));
    expect(queuedState(store)).toBe("reserved");
    // Back to ready (a reservation that lapsed): the intent went with the placement.
    await poll(client, { ...created, state: "ready" });
    expect(client.runNows).toEqual([]);
  });

  test("Queue never sends run-now, and a new enqueue drops a Start now still waiting", async () => {
    const client = capable();
    const store = new Store(client, { ...DEFAULT_FORM, prompt: "fix it" });
    await store.startNow();
    const first = firstCreate(client);
    store.setPrompt("and this");
    await store.spawn();
    const second = client.creates[1];
    if (second === undefined) throw new Error("second create missing");

    // The first task shows ready too: were its intent still held, something would read and send for it.
    client.onQueue = async () => ({
      tasks: [
        { ...first, state: "ready" },
        { ...second, state: "ready" },
      ],
      at: 2,
    });
    timers.fire(QUEUE_POLL_MS);
    await drain();
    expect(queuedState(store)).toBe("ready");
    expect(client.runNows).toEqual([]);
  });

  test("a refusal says why on the queued verdict, and is gone once the task moves past waiting", async () => {
    const client = capable();
    client.onRunNow = async () => ({ ok: false, code: "unplaceable", message: "held" });
    const store = new Store(client, { ...DEFAULT_FORM, prompt: "fix it" });
    const detach = store.attach();
    await store.startNow();
    const created = firstCreate(client);

    client.onQueue = async () => ({ tasks: [{ ...created, state: "ready" }], at: 2 });
    client.nudge({ at: 2, tasks: [created.id] });
    await until(() => store.getState().startNowRefusal !== null, "the refusal");
    const message = "Something besides the session limit keeps it from every machine — see why it waits.";
    expect(store.getState().startNowRefusal).toEqual({ taskId: created.id, message });
    expect(queuedState(store)).toBe("ready");
    const verdict = store.getState().verdict;
    if (verdict === null) throw new Error("verdict missing");
    const body = describeVerdict(verdict, [], {}, 1, null, store.getState().startNowRefusal).body;
    expect(body).toEndWith(`Couldn't start it at once: ${message}`);
    // Nothing queues the Work screen's notice for it: the verdict is where it was asked.
    expect(store.getState().workNotice).toBeNull();

    // A reservation that lapses back to ready must not bring the note back.
    await poll(client, reserved(created));
    expect(store.getState().startNowRefusal).toBeNull();
    detach();
  });

  test("a run-now that throws shows the transport failure on the verdict", async () => {
    const client = capable();
    client.onRunNow = async () => {
      throw new RequestFailure("dropped", "socket closed", "relay");
    };
    const store = new Store(client, { ...DEFAULT_FORM, prompt: "fix it" });
    await store.startNow();
    const created = firstCreate(client);
    await poll(client, { ...created, state: "ready" });
    await until(() => store.getState().startNowRefusal !== null, "the refusal");
    expect(store.getState().startNowRefusal?.message).toContain("Refresh to see whether it did.");
  });

  test("a create whose answer was lost keeps the Start now for its retry", async () => {
    const client = capable();
    client.onCreate = async () => {
      throw new RequestFailure("timeout", "store-put timed out after 10000ms", "relay");
    };
    const store = new Store(client, { ...DEFAULT_FORM, prompt: "fix it" });
    await store.startNow();
    const verdict = store.getState().verdict;
    if (verdict?.kind !== "unqueued") throw new Error("expected unqueued");
    expect(verdict.runNow).toBe(true);

    client.onCreate = async () => ({ ok: true, landedEarlier: true });
    await store.retryEnqueue(verdict);
    await poll(client, { ...firstCreate(client), state: "ready" });
    expect(client.runNows).toEqual([firstCreate(client).id]);
  });

  test("a verdict left before the task is ready still sends, and a refusal lands on the Queue notice", async () => {
    const client = capable();
    client.onRunNow = async () => ({ ok: false, code: "unplaceable", message: "held" });
    const fake = fakeHistory();
    const store = new Store(client, { ...DEFAULT_FORM, prompt: "fix it" });
    await store.startNow();
    const created = firstCreate(client);
    store.startAnother();
    fake.settle(store);
    fake.restore();
    expect(store.getState().verdict).toBeNull();

    client.onQueue = async () => ({ tasks: [{ ...created, state: "ready" }], at: 2 });
    timers.fire(QUEUE_POLL_MS);
    await until(() => client.runNows.length > 0, "the run-now");
    await until(() => store.getState().workNotice !== null, "the notice");
    expect(client.runNows).toEqual([created.id]);
    expect(store.getState().workNotice).toStartWith(`Couldn't start "fix it" at once:`);
    expect(store.getState().workNotice).toContain("see why it waits");
    expect(store.getState().startNowRefusal).toBeNull();

    // Opening the Work screen reads it whole; that read must not take the note down before it is seen.
    const notice = store.getState().workNotice;
    client.onQueue = async () => ({ tasks: [{ ...created, state: "ready" }], holds: [], at: 3 });
    store.openWork();
    await until(() => store.getState().queueView?.kind === "ok", "the queue read");
    expect(store.getState().workNotice).toBe(notice);
    await store.refreshQueue();
    expect(store.getState().workNotice).toBeNull();
  });

  test("an answer that comes after the verdict moved to another task shows nowhere", async () => {
    const client = capable();
    const slow = Promise.withResolvers<TaskReply | null>();
    client.onRunNow = () => slow.promise;
    const store = new Store(client, { ...DEFAULT_FORM, prompt: "fix it" });
    await store.startNow();
    const created = firstCreate(client);
    await poll(client, { ...created, state: "ready" });
    await until(() => client.runNows.length > 0, "the run-now");

    store.setPrompt("and this");
    await store.spawn();
    slow.resolve({ ok: false, code: "unplaceable", message: "held" });
    await drain();
    expect(store.getState().startNowRefusal).toBeNull();
    expect(store.getState().workNotice).toBeNull();
  });

  test("dispatching (a pass placing it) or finished (a cancel or end): no note, one read, and the follow goes on", async () => {
    for (const code of ["dispatching", "finished"] as const) {
      const client = capable();
      const answer = Promise.withResolvers<TaskReply | null>();
      client.onRunNow = () => answer.promise;
      const store = new Store(client, { ...DEFAULT_FORM, prompt: "fix it" });
      // oxlint-disable-next-line no-await-in-loop -- one store at a time
      await store.startNow();
      const created = firstCreate(client);
      // oxlint-disable-next-line no-await-in-loop -- as above
      await poll(client, { ...created, state: "ready" });
      expect(client.runNows).toHaveLength(1);

      const asked = client.queueRequests.length;
      const armed = timers.armed(QUEUE_POLL_MS);
      answer.resolve({ ok: false, code, message: "x" });
      // oxlint-disable-next-line no-await-in-loop -- as above
      await drain();
      // Before any read could show it reserved: the answer alone says nothing to the person.
      expect(store.getState().startNowRefusal).toBeNull();
      expect(store.getState().workNotice).toBeNull();
      expect(client.queueRequests.length).toBe(asked + 1);
      expect(timers.armed(QUEUE_POLL_MS)).toBe(armed);

      // oxlint-disable-next-line no-await-in-loop -- as above
      await poll(client, reserved(created));
      expect(queuedState(store)).toBe("reserved");
      expect(client.runNows).toHaveLength(1);
    }
  });

  test("not_waiting keeps the intent reading: a later ready asks again, and never more than twice", async () => {
    const client = capable();
    client.onRunNow = async () => ({ ok: false, code: "not_waiting", message: "x" });
    const store = new Store(client, { ...DEFAULT_FORM, prompt: "fix it" });
    await store.startNow();
    const created = firstCreate(client);

    await poll(client, { ...created, state: "ready" });
    expect(client.runNows).toHaveLength(1);
    await poll(client, { ...created, state: "queued" });
    expect(client.runNows).toHaveLength(1);
    await poll(client, { ...created, state: "ready" });
    expect(client.runNows).toHaveLength(2);
    await poll(client, { ...created, state: "ready" });
    expect(client.runNows).toHaveLength(2);
    expect(store.getState().startNowRefusal).toBeNull();
    expect(store.getState().workNotice).toBeNull();
  });

  test("a long stretch with no leader spends no reads, and the ready after it still sends", async () => {
    const client = capable();
    const store = new Store(client, { ...DEFAULT_FORM, prompt: "fix it" });
    const detach = store.attach();
    await store.startNow();
    const created = firstCreate(client);
    client.emit({ scheduler: { kind: "none" } });
    client.onQueue = async () => {
      throw new RequestFailure("no_leader", "no scheduler is leading");
    };
    for (let n = 0; n < QUEUE_POLLS * 2; n += 1) {
      timers.fire(QUEUE_POLL_MS);
      // oxlint-disable-next-line no-await-in-loop -- one poll at a time
      await drain();
    }
    client.onQueue = async () => ({ tasks: [{ ...created, state: "ready" }], at: 2 });
    client.emit({ scheduler: { kind: "ready", deviceId: "dev-a", term: 1 } });
    await until(() => client.runNows.length === 1, "the run-now");
    expect(client.runNows).toEqual([created.id]);
    detach();
  });

  test("reads that reach a leader spend the budget: once spent, the intent lapses unsent and silent", async () => {
    const client = capable();
    const fake = fakeHistory();
    const store = new Store(client, { ...DEFAULT_FORM, prompt: "fix it" });
    await store.startNow();
    const created = firstCreate(client);
    // Dismissed, so only the intent's own chain reads.
    store.startAnother();
    fake.settle(store);
    fake.restore();
    for (let n = 0; n < QUEUE_POLLS; n += 1) {
      // oxlint-disable-next-line no-await-in-loop -- one poll at a time
      await poll(client, { ...created, state: "queued" });
    }
    expect(timers.armed(QUEUE_POLL_MS)).toBe(0);
    client.nudge({ at: 3, tasks: [created.id] });
    await drain();
    expect(client.runNows).toEqual([]);
    expect(store.getState().workNotice).toBeNull();
  });

  test("a second Start now while one is waiting replaces it", async () => {
    const client = capable();
    const store = new Store(client, { ...DEFAULT_FORM, prompt: "fix it" });
    await store.startNow();
    const first = firstCreate(client);
    store.setPrompt("and this");
    await store.startNow();
    const second = client.creates[1];
    if (second === undefined) throw new Error("second create missing");

    client.onQueue = async () => ({
      tasks: [
        { ...first, state: "ready" },
        { ...second, state: "ready" },
      ],
      at: 2,
    });
    timers.fire(QUEUE_POLL_MS);
    await until(() => client.runNows.length > 0, "the run-now");
    await drain();
    expect(client.runNows).toEqual([second.id]);
  });

  test("a run-now refused unsent for want of a leader is asked once more, then says so", async () => {
    const client = capable();
    client.onRunNow = async () => {
      throw new RequestFailure("no_leader", "no scheduler is leading");
    };
    const store = new Store(client, { ...DEFAULT_FORM, prompt: "fix it" });
    await store.startNow();
    const created = firstCreate(client);
    await poll(client, { ...created, state: "ready" });
    expect(client.runNows).toHaveLength(1);
    expect(store.getState().startNowRefusal).toBeNull();

    await poll(client, { ...created, state: "ready" });
    expect(client.runNows).toHaveLength(2);
    expect(store.getState().startNowRefusal?.message).toBeDefined();
    await poll(client, { ...created, state: "ready" });
    expect(client.runNows).toHaveLength(2);
  });

  test("a busy answer after the follow ran out still gets its one more ask", async () => {
    const client = capable();
    const busy = Promise.withResolvers<TaskReply | null>();
    client.onRunNow = () => busy.promise;
    const store = new Store(client, { ...DEFAULT_FORM, prompt: "fix it" });
    await store.startNow();
    const created = firstCreate(client);
    for (let n = 0; n < QUEUE_POLLS; n += 1) {
      // oxlint-disable-next-line no-await-in-loop -- one poll at a time
      await poll(client, { ...created, state: "ready" });
    }
    expect(followEnd(store)).toBeDefined();
    expect(timers.armed(QUEUE_POLL_MS)).toBe(0);

    busy.resolve({ ok: false, code: "conflict", message: "x" });
    await drain();
    expect(timers.armed(QUEUE_POLL_MS)).toBe(1);
    client.onRunNow = async (id) => ({ task: reserved({ ...created, id }) });
    await poll(client, { ...created, state: "ready" });
    expect(client.runNows).toHaveLength(2);
    expect(queuedState(store)).toBe("reserved");
    expect(store.getState().startNowRefusal).toBeNull();
  });

  test("a ready sighting under an unverified leader holds the ask, not the intent", async () => {
    const client = capable();
    const store = new Store(client, { ...DEFAULT_FORM, prompt: "fix it" });
    const detach = store.attach();
    await store.startNow();
    const created = firstCreate(client);
    client.emit({ scheduler: { kind: "unverified", deviceId: "dev-a", term: 2 } });
    await poll(client, { ...created, state: "ready" });
    expect(client.runNows).toEqual([]);
    expect(store.getState().startNowRefusal).toBeNull();

    client.emit({ scheduler: { kind: "ready", deviceId: "dev-a", term: 2 } });
    await poll(client, { ...created, state: "ready" });
    expect(client.runNows).toEqual([created.id]);
    detach();
  });

  test("with no leader the Start now stops reading too, and asks on the first ready sighting once one leads", async () => {
    const client = capable();
    const store = new Store(client, { ...DEFAULT_FORM, prompt: "fix it" });
    const detach = store.attach();
    await store.startNow();
    const created = firstCreate(client);
    client.emit({ scheduler: { kind: "none" } });
    client.onQueue = async () => {
      throw new RequestFailure("no_leader", "no scheduler is leading");
    };
    const asked = client.queueRequests.length;
    // The follow's poll and the intent's read both come due, and both find nobody to ask.
    timers.fire(QUEUE_POLL_MS);
    await until(() => client.queueRequests.length === asked + 2, "both reads");
    await drain();
    expect(timers.armed(QUEUE_POLL_MS)).toBe(0);

    client.onQueue = async () => ({ tasks: [{ ...created, state: "ready" }], at: 2 });
    client.emit({ scheduler: { kind: "ready", deviceId: "dev-a", term: 3 } });
    await until(() => client.runNows.length === 1, "the run-now once a leader leads");
    expect(client.runNows).toEqual([created.id]);
    detach();
  });

  test("a Start now whose last read finds the leader gone is parked, not forgotten, and asks once a leader leads", async () => {
    const client = capable();
    client.onQueue = async () => {
      throw new RequestFailure("no_leader", "the relay has no leader to route to");
    };
    const store = new Store(client, { ...DEFAULT_FORM, prompt: "fix it" });
    const detach = store.attach();
    await store.startNow();
    const created = firstCreate(client);
    for (let n = 1; n < QUEUE_POLLS; n += 1) {
      timers.fire(QUEUE_POLL_MS);
      // oxlint-disable-next-line no-await-in-loop -- one round at a time
      await drain();
    }
    client.onQueue = async () => {
      client.emit({ scheduler: { kind: "none" } });
      throw new RequestFailure("no_leader", "no scheduler is leading");
    };
    timers.fire(QUEUE_POLL_MS);
    await drain();
    expect(timers.armed(QUEUE_POLL_MS)).toBe(0);

    client.onQueue = async () => ({ tasks: [{ ...created, state: "ready" }], at: 2 });
    client.emit({ scheduler: { kind: "ready", deviceId: "dev-a", term: 3 } });
    await until(() => client.runNows.length === 1, "the run-now once a leader leads");
    expect(client.runNows).toEqual([created.id]);
    detach();
  });

  test("a follow that stops on a refused read leaves the run-now out to answer on the verdict", async () => {
    const client = capable();
    const answer = Promise.withResolvers<TaskReply | null>();
    client.onRunNow = () => answer.promise;
    const store = new Store(client, { ...DEFAULT_FORM, prompt: "fix it" });
    await store.startNow();
    const created = firstCreate(client);
    await poll(client, { ...created, state: "ready" });
    expect(client.runNows).toHaveLength(1);

    client.onQueue = async () => ({ ok: false, code: "not_leader", message: "x" });
    timers.fire(QUEUE_POLL_MS);
    await drain();
    expect(followEnd(store)).toMatchObject({ kind: "refused" });

    answer.resolve({ ok: false, code: "unplaceable", message: "held" });
    await until(() => store.getState().startNowRefusal !== null, "the refusal");
    expect(store.getState().startNowRefusal?.taskId).toBe(created.id);
  });

  test("detaching ends the intent: no timer stays armed, and a late answer arms none", async () => {
    const client = capable();
    const answer = Promise.withResolvers<TaskReply | null>();
    client.onRunNow = () => answer.promise;
    const store = new Store(client, { ...DEFAULT_FORM, prompt: "fix it" });
    const detach = store.attach();
    await store.startNow();
    const created = firstCreate(client);
    await poll(client, { ...created, state: "ready" });
    detach();
    expect(timers.armed(QUEUE_POLL_MS)).toBe(0);

    answer.resolve({ ok: false, code: "conflict", message: "x" });
    await drain();
    expect(timers.armed(QUEUE_POLL_MS)).toBe(0);
    expect(store.getState().startNowRefusal).toBeNull();
  });

  test("a busy leader gets one more ask on the next ready sighting, then the note points at Start now", async () => {
    const client = capable();
    client.onRunNow = async () => ({ ok: false, code: "conflict", message: "x" });
    const store = new Store(client, { ...DEFAULT_FORM, prompt: "fix it" });
    await store.startNow();
    const created = firstCreate(client);
    await poll(client, { ...created, state: "ready" });
    await drain();
    expect(client.runNows).toHaveLength(1);
    expect(store.getState().startNowRefusal).toBeNull();

    await poll(client, { ...created, state: "ready" });
    await until(() => store.getState().startNowRefusal !== null, "the note");
    expect(client.runNows).toHaveLength(2);
    expect(store.getState().startNowRefusal?.message).toContain("Start now on the Work screen");

    await poll(client, { ...created, state: "ready" });
    expect(client.runNows).toHaveLength(2);
  });

  test("a leader that stopped advertising run-now is told so, and nothing is sent", async () => {
    const client = capable();
    const store = new Store(client, { ...DEFAULT_FORM, prompt: "fix it" });
    const detach = store.attach();
    await store.startNow();
    const created = firstCreate(client);
    client.emit({ machines: [autoMachine("dev-a"), autoMachine("dev-b")] });
    await poll(client, { ...created, state: "ready" });
    expect(client.runNows).toEqual([]);
    expect(store.getState().startNowRefusal?.message).toBe(
      "This leader can't start tasks past the queue; it stays queued.",
    );
    detach();
  });

  test("a reply after the follow ran out restarts it, so the verdict goes on to running", async () => {
    const client = capable();
    const slow = Promise.withResolvers<TaskReply | null>();
    client.onRunNow = () => slow.promise;
    const store = new Store(client, { ...DEFAULT_FORM, prompt: "fix it" });
    await store.startNow();
    const created = firstCreate(client);
    for (let n = 0; n < QUEUE_POLLS; n += 1) {
      // oxlint-disable-next-line no-await-in-loop -- one poll at a time
      await poll(client, { ...created, state: "ready" });
    }
    expect(followEnd(store)).toBeDefined();
    expect(timers.armed(QUEUE_POLL_MS)).toBe(0);

    slow.resolve({ task: reserved(created) });
    await until(() => queuedState(store) === "reserved", "the reply");
    expect(timers.armed(QUEUE_POLL_MS)).toBe(1);
    await poll(client, { ...created, state: "running" });
    expect(queuedState(store)).toBe("running");
  });

  test("a whole-queue read out before the run-now reply cannot walk the verdict back to ready", async () => {
    const client = capable();
    const store = new Store(client, { ...DEFAULT_FORM, prompt: "fix it" });
    const detach = store.attach();
    await store.startNow();
    const created = firstCreate(client);
    client.onQueue = async () => ({ tasks: [created], holds: [], at: 1 });
    store.openWork();
    await until(() => store.getState().queueView?.kind === "ok", "the queue read");

    const slowRun = Promise.withResolvers<TaskReply | null>();
    client.onRunNow = () => slowRun.promise;
    await poll(client, { ...created, state: "ready" });
    await until(() => client.runNows.length > 0, "the run-now");

    const slowRead = Promise.withResolvers<QueueReply | null>();
    client.onQueue = () => slowRead.promise;
    client.nudge({ at: 3, tasks: [created.id] });
    await drain();
    slowRun.resolve({ task: reserved(created) });
    await until(() => queuedState(store) === "reserved", "the reply");

    slowRead.resolve({ tasks: [{ ...created, state: "ready" }], holds: [], at: 2 });
    await drain();
    expect(queuedState(store)).toBe("reserved");
    detach();
  });
});

describe("the Work screen", () => {
  let timers: ReturnType<typeof captureTimers>;
  let fake: ReturnType<typeof fakeHistory>;

  beforeEach(() => {
    timers = captureTimers();
    fake = fakeHistory();
  });

  afterEach(() => {
    timers.restore();
    fake.restore();
  });

  const waiting: Task = { ...QUEUED, id: "w-1", state: "ready" };
  const running: Task = { ...QUEUED, id: "r-1", state: "running" };

  function loaded(client: ScriptedClient): Promise<Store> {
    client.onQueue = async () => ({ tasks: [waiting, running], holds: [], at: 1 });
    const store = new Store(client);
    store.openWork();
    return until(() => store.getState().queueView?.kind === "ok", "the queue read").then(() => store);
  }

  test("opening reads the whole queue and the layer is closed by back", async () => {
    const client = new ScriptedClient();
    const store = await loaded(client);
    expect(client.queueRequests).toEqual([{}]);
    expect(store.getState().work).toBe(true);
    expect(store.getState().queueView).toEqual({
      kind: "ok",
      tasks: [waiting, running],
      holds: [],
      unreadable: [],
      idle: [],
      skew: expect.any(Number),
      at: 1,
    });

    store.dismissLayer();
    fake.settle(store);
    expect(store.getState().work).toBe(false);
    expect(fake.index()).toBe(0);
  });

  describe("a notification's link", () => {
    const outside: Task = { ...QUEUED, id: "old-1", state: "needs-input" };

    test("reads its task by name, so one outside the default listing is listed", async () => {
      const client = new ScriptedClient();
      client.onQueue = async (request) =>
        request.tasks === undefined ? { tasks: [waiting], holds: [], at: 1 } : { tasks: [outside], holds: [], at: 2 };
      const store = new Store(client);
      openDeepLink(store, { to: "task", taskId: outside.id });
      await until(() => {
        const view = store.getState().queueView;
        return view?.kind === "ok" && view.tasks.some((t) => t.id === outside.id);
      }, "the named task listed");
      expect(client.queueRequests).toEqual([{}, { tasks: [outside.id] }]);
      expect(store.getState()).toMatchObject({ work: true, focusedTask: outside.id });
    });

    test("its focus outlives every read and re-render until the row is acted on, and closing the screen drops it", async () => {
      const client = new ScriptedClient();
      const store = new Store(client);
      // A task nobody lists (pruned since): its row never arrives, so nothing acts on the focus.
      openDeepLink(store, { to: "task", taskId: "ghost-1" });
      await until(() => store.getState().queueView?.kind === "ok", "the queue read");
      await drain();
      // State patches of every other kind, as any App re-render's worth of them: the focus stays.
      await store.refreshQueue();
      store.openSettings();
      store.dismissLayer();
      fake.settle(store);
      expect(store.getState()).toMatchObject({ work: true, focusedTask: "ghost-1" });

      store.dismissLayer();
      fake.settle(store);
      expect(store.getState()).toMatchObject({ work: false, focusedTask: null });
    });
  });

  test("as a desktop column the queue is read without opening, never becomes a layer, and shows its failures", async () => {
    const client = new ScriptedClient();
    client.onQueue = async () => ({ tasks: [waiting], holds: [], at: 1 });
    const store = new Store(client);
    store.setWide(true);
    await until(() => store.getState().queueView?.kind === "ok", "the column's read");

    // The verdict's queue button asks again rather than stacking an invisible layer.
    client.onQueue = async () => ({ ok: false, code: "not_ready", message: "taking over" });
    store.openWork();
    expect(store.getState().work).toBe(false);
    expect(fake.entries()).toHaveLength(1);
    // On screen, so the refusal is told — not dropped as a read nobody sees.
    await until(() => store.getState().workNotice !== null, "the refusal");
    expect(client.queueRequests).toHaveLength(2);
  });

  test("a leader that answers with a refusal fails the screen; one with no leader says so", async () => {
    const client = new ScriptedClient();
    client.onQueue = async () => ({ ok: false, code: "not_ready", message: "taking over" });
    const store = new Store(client);
    store.openWork();
    await until(() => store.getState().queueView?.kind === "failed", "the failure");

    const none = new ScriptedClient({ scheduler: { kind: "none" } });
    none.onQueue = async () => {
      throw new RequestFailure("no_leader", "no scheduler is leading");
    };
    const lone = new Store(none);
    lone.openWork();
    await until(() => lone.getState().queueView?.kind === "failed", "no leader");
    expect(lone.getState().queueView).toMatchObject({ message: expect.stringMatching(/no scheduler/iu) });
    // No fallback to listing the relay's store: nothing is asked of it.
    expect(none.queueRequests).toHaveLength(1);
  });

  test("a queue-changed naming ids merges only those, and replaces the holds", async () => {
    const client = new ScriptedClient();
    const store = await loaded(client);
    const detach = store.attach();
    // Attaching reads the whole queue once; the nudge below is a read of its own.
    await drain();
    const done: Task = { ...waiting, state: "running" };
    client.onQueue = async (request) => {
      expect(request).toEqual({ tasks: ["w-1"] });
      return { tasks: [done], holds: [{ until: "resume", at: 9 }], at: 2 };
    };
    client.nudge({ at: 2, tasks: ["w-1"] });
    await until(() => {
      const view = store.getState().queueView;
      return view?.kind === "ok" && view.holds.length === 1;
    }, "the merge");
    expect(store.getState().queueView).toEqual({
      kind: "ok",
      tasks: [done, running],
      holds: [{ until: "resume", at: 9 }],
      unreadable: [],
      idle: [],
      skew: expect.any(Number),
      at: 2,
    });

    // No ids: the whole queue again.
    client.onQueue = async (request) => {
      expect(request).toEqual({});
      return { tasks: [done], holds: [], at: 3 };
    };
    client.nudge({ at: 3 });
    await until(() => {
      const view = store.getState().queueView;
      return view?.kind === "ok" && view.tasks.length === 1;
    }, "the whole read");
    detach();
  });

  test("a read that fails keeps the list that was shown and says so in the notice", async () => {
    const client = new ScriptedClient();
    const store = await loaded(client);
    client.onQueue = async () => ({ ok: false, code: "not_ready", message: "taking over" });
    await store.refreshQueue();
    expect(store.getState().queueView).toMatchObject({ kind: "ok" });
    expect(store.getState().workNotice).toContain("taking over");
    client.onQueue = async () => ({ tasks: [waiting], holds: [], at: 5 });
    await store.refreshQueue();
    expect(store.getState().workNotice).toBeNull();
  });

  test("dismissing the notice drops only the notice, and a later read leaves it gone", async () => {
    const client = new ScriptedClient();
    const store = await loaded(client);
    client.onQueue = async () => ({ ok: false, code: "not_ready", message: "taking over" });
    await store.refreshQueue();
    expect(store.getState().workNotice).toContain("taking over");

    store.dismissWorkNotice();
    expect(store.getState().workNotice).toBeNull();
    expect(store.getState().queueView).toMatchObject({ kind: "ok" });
    client.onQueue = async () => ({ tasks: [waiting], holds: [], at: 5 });
    await store.refreshQueue();
    expect(store.getState().workNotice).toBeNull();
  });

  test("an ask made while a read is out waits for it, then reads once more: reads are single-flight", async () => {
    const client = new ScriptedClient();
    const store = await loaded(client);
    const late = Promise.withResolvers<QueueReply | null>();
    client.onQueue = () => late.promise;
    const before = client.queueRequests.length;
    const first = store.refreshQueue();
    client.onQueue = async () => ({ tasks: [], holds: [], at: 9 });
    const second = store.refreshQueue();
    await drain();
    expect(client.queueRequests).toHaveLength(before + 1);
    late.resolve({ tasks: [waiting], holds: [], at: 1 });
    await Promise.all([first, second]);
    expect(client.queueRequests).toHaveLength(before + 2);
    expect(store.getState().queueView).toMatchObject({ kind: "ok", tasks: [], at: 9 });
  });

  test("cancel and mark done merge the task as it now stands; a refusal is the notice, a lost answer says to refresh", async () => {
    const client = new ScriptedClient();
    const store = await loaded(client);

    await store.cancelTask("w-1");
    expect(store.getState().queueView).toMatchObject({
      tasks: [{ id: "w-1", state: "cancelled" }, { id: "r-1" }],
    });
    expect(store.getState().taskAction).toBeNull();

    client.onMarkDone = async () => ({ task: { ...running, state: "done", doneBy: "manual" } });
    await store.markDone("r-1");
    expect(store.getState().queueView).toMatchObject({ tasks: [{}, { id: "r-1", state: "done", doneBy: "manual" }] });

    client.onMarkDone = async () => ({ ok: false, code: "dispatching", message: "in flight" });
    await store.markDone("w-1");
    expect(store.getState().workNotice).toContain("starting");

    client.onCancel = async () => {
      throw new RequestFailure("timeout", "cancel timed out");
    };
    await store.cancelTask("w-1");
    expect(store.getState().workNotice).toBe(
      "Cancel timed out — the machine may be asleep, or the request may have landed anyway. Refresh to see whether it did.",
    );

    client.onCancel = async () => ({ ok: false, code: "internal_error", message: "boom" });
    await store.cancelTask("w-1");
    expect(store.getState().workNotice).toBe(
      "The scheduler hit an error. It may have landed anyway. Refresh to see whether it did.",
    );

    // The next action clears the last one's notice.
    client.onCancel = async () => ({ task: { ...waiting, state: "cancelled" } });
    await store.cancelTask("w-1");
    expect(store.getState().workNotice).toBeNull();
  });

  test("run now asks the leader for that task and merges it as reserved; a refusal is the notice", async () => {
    const client = new ScriptedClient();
    const store = await loaded(client);

    await store.runNow("w-1");
    expect(client.runNows).toEqual(["w-1"]);
    expect(store.getState().queueView).toMatchObject({ tasks: [{ id: "w-1", state: "reserved" }, { id: "r-1" }] });
    expect(store.getState().taskAction).toBeNull();

    client.onRunNow = async () => ({ ok: false, code: "unplaceable", message: "held" });
    await store.runNow("w-1");
    expect(store.getState().workNotice).toBe(
      "Something besides the session limit keeps it from every machine — see why it waits.",
    );
  });

  describe("passTask", () => {
    const at = { deviceId: "dev-a", exclave: "default", clone: "app" };
    const live: Task = {
      id: "r-1",
      spec: { repo: ORIGIN, mode: "worktree", prompt: "fix it", title: "fix-it" },
      state: "running",
      assignment: { ...at, window: "fix-it" },
      createdAt: 1,
    };
    const successor: Task = {
      id: "t-next",
      spec: {
        repo: ORIGIN,
        mode: "worktree",
        succeeds: { task: "r-1", account: "acct", at, trigger: "manual" },
      },
      state: "blocked",
      createdAt: 2,
    };

    /** The leader (dev-a) and the machine the task runs on (also dev-a) advertise `successor` unless held back. */
    const capable = (capabilities: readonly string[] = [CAPABILITIES.successor]): ScriptedClient =>
      new ScriptedClient({
        machines: [autoMachine("dev-a", { capabilities: [...capabilities] }), autoMachine("dev-b")],
      });

    async function withRunning(client: ScriptedClient): Promise<Store> {
      client.onQueue = async () => ({ tasks: [live], holds: [], at: 1 });
      const store = new Store(client);
      store.openWork();
      await until(() => store.getState().queueView?.kind === "ok", "the queue read");
      return store;
    }

    test("sends one pass, and lists the task as it now stands and the successor at once", async () => {
      const client = capable();
      client.onPass = async (id) => ({
        task: { ...live, id, state: "superseded", successor: "t-next" },
        successorId: "t-next",
        successor,
      });
      const store = await withRunning(client);
      await store.passTask("r-1");
      expect(client.passes).toEqual(["r-1"]);
      expect(store.getState().workNotice).toBeNull();
      expect(store.getState().taskAction).toBeNull();
      const view = store.getState().queueView;
      const listed = view?.kind === "ok" ? view.tasks : [];
      expect(listed.map((t) => [t.id, t.state])).toEqual([
        ["t-next", "blocked"],
        ["r-1", "superseded"],
      ]);
    });

    test("writes nothing for a task the list no longer holds, or one the offer refuses, or a leader that cannot", async () => {
      const client = capable();
      const store = await withRunning(client);
      await store.passTask("gone");
      expect(store.getState().workNotice).toBe("That task is no longer listed.");
      const old = capable([]);
      const oldStore = await withRunning(old);
      await oldStore.passTask("r-1");
      expect(oldStore.getState().workNotice).toContain("No verified scheduler that can pass a task to a successor");
      const asking = capable();
      asking.onQueue = async () => ({ tasks: [{ ...live, state: "needs-input" }], holds: [], at: 1 });
      const waitingStore = new Store(asking);
      waitingStore.openWork();
      await until(() => waitingStore.getState().queueView?.kind === "ok", "the queue read");
      await waitingStore.passTask("r-1");
      expect(waitingStore.getState().workNotice).toContain("waiting for you");
      expect([client.passes, old.passes, asking.passes]).toEqual([[], [], []]);
    });

    test("a refusal is worded; a lost answer or a crashed reply says it may have landed", async () => {
      const client = capable();
      const store = await withRunning(client);
      client.onPass = async () => ({ ok: false, code: "dirty_worktree", message: "m" });
      await store.passTask("r-1");
      expect(store.getState().workNotice).toContain("uncommitted");
      expect(store.getState().workNotice).not.toContain("may have landed");
      client.onPass = async () => null;
      await store.passTask("r-1");
      expect(store.getState().workNotice).toContain("It may have landed anyway.");
      client.onPass = async () => ({ ok: false, code: "too_large", message: "m" });
      await store.passTask("r-1");
      expect(store.getState().workNotice).toContain("It may have landed anyway.");
      client.onPass = async () => {
        throw new RequestFailure("timeout", "no reply");
      };
      await store.passTask("r-1");
      expect(store.getState().workNotice).toContain("Refresh to see whether it did.");
      expect(store.getState().taskAction).toBeNull();
    });
  });

  describe("continueTask", () => {
    const at = { deviceId: "dev-a", exclave: "default", clone: "app" };
    const failed: Task = {
      id: "f-1",
      spec: {
        repo: ORIGIN,
        mode: "worktree",
        prompt: "fix it",
        title: "fix-it",
        model: "opus",
        pin: { deviceId: "dev-b" },
      },
      state: "failed",
      failure: { code: "session_failed", message: "the session ended with exit 137" },
      assignment: { ...at, window: "fix-it" },
      createdAt: 1,
    };

    async function withFailed(client: ScriptedClient): Promise<Store> {
      client.onQueue = async () => ({ tasks: [failed], holds: [], at: 1 });
      const store = new Store(client);
      store.openWork();
      await until(() => store.getState().queueView?.kind === "ok", "the queue read");
      return store;
    }

    const capable = (): ScriptedClient =>
      new ScriptedClient({
        machines: [
          autoMachine("dev-a", { capabilities: [CAPABILITIES.continueTask, CAPABILITIES.continueSession] }),
          autoMachine("dev-b", { capabilities: [CAPABILITIES.continueTask, CAPABILITIES.continueSession] }),
        ],
      });

    test("writes a continue task aimed at the exact clone, as the PWA's, and lists it at once", async () => {
      const client = capable();
      const store = await withFailed(client);
      await store.continueTask("f-1");

      expect(client.creates).toHaveLength(1);
      const [created] = client.creates;
      expect(created?.spec).toEqual({
        repo: ORIGIN,
        mode: "continue",
        title: "fix-it",
        model: "opus",
        continues: { task: "f-1", at },
        client: "pwa",
      });
      expect(created?.state).toBe("queued");
      expect(store.getState().workNotice).toBeNull();
      expect(store.getState().taskAction).toBeNull();
      const view = store.getState().queueView;
      expect(view?.kind === "ok" ? view.tasks.map((t) => t.id) : []).toEqual([String(created?.id), "f-1"]);
    });

    test("carries the task's requires only to a leader that routes on traits, and writes nothing to one that does not", async () => {
      const requiring: Task = { ...failed, spec: { ...failed.spec, requires: ["atlas"] } };
      const withTraits = (leader: readonly string[]): ScriptedClient => {
        const client = new ScriptedClient({
          machines: [
            autoMachine("dev-a", {
              capabilities: [CAPABILITIES.continueTask, CAPABILITIES.continueSession, ...leader],
            }),
            autoMachine("dev-b", { capabilities: [CAPABILITIES.continueTask, CAPABILITIES.continueSession] }),
          ],
        });
        client.onQueue = async () => ({ tasks: [requiring], holds: [], at: 1 });
        return client;
      };
      const open = async (client: ScriptedClient): Promise<Store> => {
        const store = new Store(client);
        store.openWork();
        await until(() => store.getState().queueView?.kind === "ok", "the queue read");
        return store;
      };

      const old = withTraits([]);
      const oldStore = await open(old);
      await oldStore.continueTask("f-1");
      expect(old.creates).toEqual([]);
      expect(oldStore.getState().workNotice).toContain("can't route on traits");

      const current = withTraits([CAPABILITIES.traits]);
      await (await open(current)).continueTask("f-1");
      expect(current.creates[0]?.spec).toMatchObject({ mode: "continue", requires: ["atlas"] });
    });

    test("an answer that never came says it may have landed; a refusal says nothing was stored", async () => {
      const client = capable();
      const store = await withFailed(client);
      client.onCreate = async () => null;
      await store.continueTask("f-1");
      expect(store.getState().workNotice).toContain("Couldn't read the relay's answer");
      expect(store.getState().workNotice).toContain("It may have landed anyway.");

      client.onCreate = async () => ({ ok: false, code: "store_full", message: "full" });
      await store.continueTask("f-1");
      expect(store.getState().workNotice).not.toContain("may have landed");
      expect(store.getState().workNotice).toContain("full");
      const view = store.getState().queueView;
      expect(view?.kind === "ok" && view.tasks).toEqual([failed]);
    });

    test("writes nothing for a task the list no longer holds, or one the offer refuses", async () => {
      const client = capable();
      const store = await withFailed(client);
      await store.continueTask("gone");
      expect(store.getState().workNotice).toBe("That task is no longer listed.");

      // dev-b leads and can, but the machine it ran on (dev-a) cannot.
      const detach = store.attach();
      client.emit({
        machines: [
          autoMachine("dev-a"),
          autoMachine("dev-b", { capabilities: [CAPABILITIES.continueTask, CAPABILITIES.continueSession] }),
        ],
        scheduler: { kind: "ready", deviceId: "dev-b", term: 1 },
      });
      await store.continueTask("f-1");
      detach();
      expect(store.getState().workNotice).toContain("can't continue a session yet");
      expect(client.creates).toEqual([]);
    });

    test("checks the leader at the tap, not only when the button was drawn", async () => {
      const client = capable();
      const store = await withFailed(client);
      const detach = store.attach();
      // The leader changed to one that cannot take a continue task (or went away) after the row was drawn.
      client.emit({
        machines: [
          autoMachine("dev-a", { capabilities: [CAPABILITIES.continueTask, CAPABILITIES.continueSession] }),
          autoMachine("dev-b"),
        ],
        scheduler: { kind: "ready", deviceId: "dev-b", term: 2 },
      });
      await store.continueTask("f-1");
      expect(store.getState().workNotice).toContain("No verified scheduler");
      client.emit({ scheduler: { kind: "none" } });
      await store.continueTask("f-1");
      detach();
      expect(store.getState().workNotice).toContain("No verified scheduler");
      expect(client.creates).toEqual([]);
      expect(store.getState().taskAction).toBeNull();
    });

    test("writes nothing for a task something already continues", async () => {
      const client = capable();
      const continuation: Task = {
        id: "c-1",
        spec: { repo: ORIGIN, mode: "continue", continues: { task: "f-1", at } },
        state: "needs-input",
        createdAt: 2,
      };
      client.onQueue = async () => ({ tasks: [failed, continuation], holds: [], at: 1 });
      const store = new Store(client);
      store.openWork();
      await until(() => store.getState().queueView?.kind === "ok", "the queue read");
      await store.continueTask("f-1");
      expect(store.getState().workNotice).toContain("already underway");
      expect(client.creates).toEqual([]);
    });

    describe("an awaiting-merge task whose PR is blocked", () => {
      const prUrl = "https://github.com/acme/app/pull/7";
      const stuck = (): Task => ({
        id: "w-1",
        spec: { repo: ORIGIN, mode: "worktree", prompt: "fix it", title: "fix-it", model: "opus" },
        state: "awaiting-merge",
        assignment: { ...at, window: "fix-it" },
        createdAt: Date.now() - 1_000,
        prUrl,
        pr: { state: "open", required: "failing", failing: ["test (ubuntu)"], merge: "blocked", at: Date.now() },
      });
      const caps = [CAPABILITIES.continueTask, CAPABILITIES.continueSession, CAPABILITIES.continueHandoff];

      async function withStuck(client: ScriptedClient, task: Task): Promise<Store> {
        client.onQueue = async () => ({ tasks: [task], holds: [], at: 1 });
        const store = new Store(client);
        store.openWork();
        await until(() => store.getState().queueView?.kind === "ok", "the queue read");
        return store;
      }

      test("writes a continue task resuming the leader's pointer, with the fixed brief as its prompt", async () => {
        const client = new ScriptedClient({ machines: [autoMachine("dev-a", { capabilities: caps })] });
        const store = await withStuck(client, {
          ...stuck(),
          continuedBy: { task: "c-0", createdAt: Date.now() - 500 },
        });
        await store.continueTask("w-1");
        expect(store.getState().workNotice).toBeNull();
        expect(client.creates).toHaveLength(1);
        const spec = client.creates[0]?.spec;
        expect(spec).toMatchObject({ mode: "continue", model: "opus", continues: { task: "c-0", at }, client: "pwa" });
        expect(spec?.prompt).toContain(prUrl);
        expect(spec?.prompt).toContain("test (ubuntu)");
      });

      test("without a pointer it resumes the task itself", async () => {
        const client = new ScriptedClient({ machines: [autoMachine("dev-a", { capabilities: caps })] });
        const store = await withStuck(client, stuck());
        await store.continueTask("w-1");
        expect(client.creates[0]?.spec).toMatchObject({ continues: { task: "w-1", at } });
      });

      test("a leader that does not advertise continueHandoff is never asked", async () => {
        const client = new ScriptedClient({
          machines: [autoMachine("dev-a", { capabilities: [CAPABILITIES.continueTask, CAPABILITIES.continueSession] })],
        });
        const store = await withStuck(client, stuck());
        await store.continueTask("w-1");
        expect(client.creates).toEqual([]);
        expect(store.getState().workNotice).not.toBeNull();
      });
    });

    test("a second tap while the first continuation waits writes nothing and names the first", async () => {
      const client = capable();
      const store = await withFailed(client);
      await store.continueTask("f-1");
      await store.continueTask("f-1");
      expect(client.creates).toHaveLength(1);
      expect(store.getState().workNotice).toContain(`Already continuing as task ${client.creates[0]?.id}`);
    });
  });

  test("pause and resume replace the holds with the leader's answer, and a refusal is the notice", async () => {
    const client = new ScriptedClient();
    const store = await loaded(client);
    const requests: unknown[] = [];
    client.onPause = async (request) => {
      requests.push(request);
      return { holds: [{ until: "resume", at: 5 }] };
    };
    await store.pauseQueue();
    expect(store.getState().queueView).toMatchObject({ holds: [{ until: "resume", at: 5 }] });
    expect(requests).toEqual([{ until: "resume" }]);

    const resumed: unknown[] = [];
    client.onResume = async (request) => {
      resumed.push(request);
      return { holds: [] };
    };
    await store.resumeQueue("acct");
    await store.resumeQueue();
    expect(resumed).toEqual([{ account: "acct" }, {}]);
    expect(store.getState().queueView).toMatchObject({ holds: [] });
    expect(store.getState().pausing).toBe(false);

    client.onPause = async () => ({ ok: false, code: "not_ready", message: "taking over" });
    await store.pauseQueue();
    expect(store.getState().workNotice).toContain("taking over");
  });

  test("an account's switch pauses or resumes that account, its failure on the card, not the queue's notice", async () => {
    const client = new ScriptedClient();
    const store = await loaded(client);
    const paused: unknown[] = [];
    const resumed: unknown[] = [];
    let release = (): void => {};
    client.onPause = async (request) => {
      paused.push(request);
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return { holds: [{ account: "acct", until: "resume", at: 5 }] };
    };
    const closing = store.setAccountOpen("acct", false);
    expect(store.getState().accountOpen).toEqual({ kind: "sending", accountId: "acct", open: false });
    // One ask at a time: a second flip while the first is out sends nothing.
    await store.setAccountOpen("acct", true);
    release();
    await closing;
    expect(paused).toEqual([{ until: "resume", account: "acct" }]);
    expect(store.getState()).toMatchObject({
      accountOpen: null,
      pausing: false,
      queueView: { holds: [{ account: "acct", until: "resume" }] },
    });

    client.onResume = async (request) => {
      resumed.push(request);
      return { ok: false, code: "not_ready", message: "taking over" };
    };
    await store.setAccountOpen("acct", true);
    expect(resumed).toEqual([{ account: "acct" }]);
    expect(store.getState().accountOpen).toMatchObject({ kind: "failed", accountId: "acct" });
    expect(store.getState().workNotice).toBeNull();
  });

  test("setting the session limit shows the leader's answer at once; lifting it drops the denominator", async () => {
    const client = new ScriptedClient({
      machines: [autoMachine("dev-a", { capabilities: [CAPABILITIES.limits] }), autoMachine("dev-b")],
    });
    client.onQueue = async () => ({ tasks: [], at: 1, limitsUnreadable: true });
    const store = new Store(client);
    store.openWork();
    await until(() => store.getState().queueView?.kind === "ok", "the queue read");
    expect(store.getState().queueView).toMatchObject({ limitsUnreadable: true });

    client.onQueue = async () => ({ tasks: [], at: 2, globalMax: 3 });
    await store.setSessionLimit(3);
    expect(client.limitRequests).toEqual([{ fleet: 3 }]);
    expect(store.getState().queueView).toMatchObject({ globalMax: 3 });
    expect(store.getState().queueView).not.toHaveProperty("limitsUnreadable");

    client.onQueue = async () => ({ tasks: [], at: 3 });
    await store.setSessionLimit(null);
    expect(client.limitRequests).toEqual([{ fleet: 3 }, { fleet: null }]);
    expect(store.getState().queueView).not.toHaveProperty("globalMax");
    expect(store.getState().limiting).toBe(false);

    client.onSetLimits = async () => ({ ok: false, code: "conflict", message: "ask again" });
    await store.setSessionLimit(5);
    expect(store.getState().workNotice).not.toBeNull();
    expect(store.getState().queueView).not.toHaveProperty("globalMax");
  });

  test("a limit is never sent to a leader that keeps none", async () => {
    const client = new ScriptedClient();
    const store = await loaded(client);
    await store.setSessionLimit(3);
    expect(client.limitRequests).toEqual([]);
    expect(store.getState().workNotice).toContain("session limit");
  });

  test("a hold changing asks the preview again: at once for our own, after the quiet for a read's", async () => {
    const client = new ScriptedClient();
    client.onPreview = async () => ({ decision: DECISION });
    const store = await loaded(client);
    store.pickMachine(null);
    await until(() => store.getState().preview?.kind === "ok", "the first preview");
    client.previews.length = 0;

    client.onPause = async () => ({ holds: [{ until: "resume", at: 5 }] });
    await store.pauseQueue();
    expect(client.previews).toHaveLength(1);
    client.onResume = async () => ({ holds: [] });
    await store.resumeQueue();
    expect(client.previews).toHaveLength(2);

    // The same holds read back ask nothing; another device's pause does.
    await store.refreshQueue();
    expect(timers.armed(PREVIEW_DEBOUNCE_MS)).toBe(0);
    client.onQueue = async () => ({ tasks: [waiting, running], holds: [{ until: "resume", at: 9 }], at: 2 });
    await store.refreshQueue();
    expect(timers.armed(PREVIEW_DEBOUNCE_MS)).toBe(1);
    timers.fire(PREVIEW_DEBOUNCE_MS);
    await until(() => client.previews.length === 3, "the preview under the new hold");

    // A failed pause changed nothing to ask about.
    client.onPause = async () => ({ ok: false, code: "not_ready", message: "taking over" });
    await store.pauseQueue();
    expect(client.previews).toHaveLength(3);
  });

  test("a nudge whose read places a task or ends one asks the preview again once the burst settles; a beat does not", async () => {
    const client = new ScriptedClient();
    client.onPreview = async () => ({ decision: DECISION });
    const store = await loaded(client);
    const detach = store.attach();
    store.pickMachine(null);
    await until(() => store.getState().preview?.kind === "ok", "the first preview");
    client.previews.length = 0;

    // The running task's own beat (asking a question) holds the same machine: nothing to ask.
    const asking: Task = { ...running, state: "needs-input" };
    client.onQueue = async () => ({ tasks: [asking], holds: [], at: 2 });
    client.nudge({ at: 2, tasks: [running.id] });
    await until(
      () => store.getState().queueView?.kind === "ok" && queueTasks(store)[1]?.state === "needs-input",
      "the beat read",
    );
    expect(timers.armed(PREVIEW_DEBOUNCE_MS)).toBe(0);

    // Queued from another device, then placed, then a second one placed: one ask for the settled burst.
    const placed: Task = { ...waiting, state: "running" };
    client.onQueue = async () => ({ tasks: [placed], holds: [], at: 3 });
    client.nudge({ at: 3, tasks: [waiting.id] });
    await until(() => queueTasks(store)[0]?.state === "running", "the placement read");
    expect(timers.armed(PREVIEW_DEBOUNCE_MS)).toBe(1);
    const other: Task = { ...QUEUED, id: "o-1", state: "reserved" };
    client.onQueue = async () => ({ tasks: [other], holds: [], at: 4 });
    client.nudge({ at: 4, tasks: [other.id] });
    await until(() => queueTasks(store).some((t) => t.id === other.id), "the second placement read");
    expect(timers.armed(PREVIEW_DEBOUNCE_MS)).toBe(1);
    timers.fire(PREVIEW_DEBOUNCE_MS);
    await until(() => client.previews.length === 1, "one preview for the burst");

    // A task leaving frees its machine too.
    const finished: Task = { ...asking, state: "done" };
    client.onQueue = async () => ({ tasks: [finished], holds: [], at: 5 });
    client.nudge({ at: 5, tasks: [running.id] });
    await until(() => queueTasks(store).some((t) => t.state === "done"), "the end read");
    expect(timers.armed(PREVIEW_DEBOUNCE_MS)).toBe(1);
    timers.fire(PREVIEW_DEBOUNCE_MS);
    await until(() => client.previews.length === 2, "the preview after the end");
    detach();
  });

  test("a re-dialed socket reads the whole queue again, and a followed task once", async () => {
    const client = new ScriptedClient();
    const store = await loaded(client);
    const detach = store.attach();
    client.queueRequests.length = 0;

    client.emit({ status: "retrying" });
    client.emit({ status: "open" });
    await until(() => client.queueRequests.some((r) => r.tasks === undefined), "the whole read");
    expect(client.queueRequests).toEqual([{}]);
    detach();
  });

  test("a new leader makes an open screen read again", async () => {
    const client = new ScriptedClient();
    const store = await loaded(client);
    const detach = store.attach();
    client.queueRequests.length = 0;
    client.emit({ scheduler: { kind: "ready", deviceId: "dev-b", term: 2 } });
    await until(() => client.queueRequests.length === 1, "the read under the new leader");
    detach();
  });

  test("a takeover is read once its leader verifies, never while the new term is still unverified", async () => {
    const client = new ScriptedClient();
    const store = await loaded(client);
    const detach = store.attach();
    client.queueRequests.length = 0;
    client.emit({ scheduler: { kind: "unverified", deviceId: "dev-a", term: 2 } });
    await drain();
    expect(client.queueRequests).toEqual([]);
    expect(store.getState().workNotice).toBeNull();
    client.emit({ scheduler: { kind: "ready", deviceId: "dev-a", term: 2 } });
    await until(() => client.queueRequests.length === 1, "the read under the verified term");
    detach();
  });

  test("a re-dial that comes back unverified reads the whole queue once the leader verifies, even under the same term", async () => {
    const client = new ScriptedClient();
    const store = await loaded(client);
    const detach = store.attach();
    client.queueRequests.length = 0;
    client.emit({ status: "retrying" });
    client.emit({ status: "open", scheduler: { kind: "unverified", deviceId: "dev-a", term: 1 } });
    await drain();
    expect(client.queueRequests).toEqual([]);
    client.emit({ scheduler: { kind: "ready", deviceId: "dev-a", term: 1 } });
    await until(() => client.queueRequests.length === 1, "the catch-up read");
    expect(client.queueRequests).toEqual([{}]);
    detach();
  });

  test("a nudge's read that lands clears a notice a read left (an action's stays: see above)", async () => {
    const client = new ScriptedClient();
    const store = await loaded(client);
    client.onQueue = async () => {
      throw new RequestFailure("leader_unverified", "unverified");
    };
    await store.refreshQueue(undefined, true);
    expect(store.getState().workNotice).toMatch(/does not open with this key/u);
    client.onQueue = async () => ({ tasks: [waiting], holds: [], at: 8 });
    await store.refreshQueue(["w-1"], true);
    expect(store.getState().workNotice).toBeNull();
  });

  test("a nudge naming the followed task asks the leader once: the queue read it set off updates the verdict too", async () => {
    const client = new ScriptedClient();
    const store = new Store(client, { ...DEFAULT_FORM, prompt: "fix it" });
    const detach = store.attach();
    await store.spawn();
    const created = firstCreate(client);
    await drain();
    const before = client.queueRequests.length;
    const placed: Task = { ...created, state: "running" };
    client.onQueue = async () => ({ tasks: [placed], holds: [], at: 3 });
    client.nudge({ at: 3, tasks: [created.id] });
    await until(() => queuedState(store) === "running", "placed");
    await drain();
    expect(client.queueRequests.length - before).toBe(1);
    detach();
  });

  test("a reconnect while a queued verdict waits reads that task once, spending no poll", async () => {
    const client = new ScriptedClient();
    const store = new Store(client, { ...DEFAULT_FORM, prompt: "fix it" });
    const detach = store.attach();
    await store.spawn();
    const created = firstCreate(client);
    client.emit({ status: "retrying" });
    client.emit({ status: "open" });
    await until(() => client.queueRequests.some((r) => r.tasks !== undefined), "the read");
    expect(client.queueRequests.filter((r) => r.tasks !== undefined)).toEqual([{ tasks: [created.id] }]);
    detach();
  });

  test("named nudges while a read is out fold into one trailing read of their union, whole past the leader's cap", async () => {
    const client = new ScriptedClient();
    const store = await loaded(client);
    const late = Promise.withResolvers<QueueReply | null>();
    client.onQueue = () => late.promise;
    const first = store.refreshQueue();
    const asked: unknown[] = [];
    const moved: Task = { ...waiting, state: "running" };
    const moved2: Task = { ...running, state: "done" };
    client.onQueue = async (request) => {
      asked.push(request);
      return { tasks: [moved, moved2], holds: [], at: 4 };
    };
    void store.refreshQueue(["w-1"], true);
    const last = store.refreshQueue(["r-1"], true);
    late.resolve({ tasks: [], holds: [], at: 1 });
    await Promise.all([first, last]);
    expect(asked).toEqual([{ tasks: ["w-1", "r-1"] }]);
    expect(store.getState().queueView).toEqual({
      kind: "ok",
      tasks: [moved, moved2],
      holds: [],
      unreadable: [],
      idle: [],
      skew: expect.any(Number),
      at: 4,
    });

    const many = Array.from({ length: QUEUE_MAX_TASKS }, (_, i) => `m-${i}`);
    const stuck = Promise.withResolvers<QueueReply | null>();
    client.onQueue = () => stuck.promise;
    const third = store.refreshQueue(many, true);
    asked.length = 0;
    client.onQueue = async (request) => {
      asked.push(request);
      return { tasks: [], holds: [], at: 5 };
    };
    void store.refreshQueue(many.slice(0, 11), true);
    void store.refreshQueue(many.slice(11).concat(["extra", "extra-2"]), true);
    stuck.resolve({ tasks: [], holds: [], at: 4 });
    await third;
    expect(asked).toEqual([{}]);
  });

  test("a person's refresh folded into a nudge read keeps its notice behaviour, and a nudge read leaves an action's notice up", async () => {
    const client = new ScriptedClient();
    const store = await loaded(client);
    client.onMarkDone = async () => ({ ok: false, code: "dispatching", message: "in flight" });
    await store.markDone("w-1");
    expect(store.getState().workNotice).toContain("starting");

    const late = Promise.withResolvers<QueueReply | null>();
    client.onQueue = () => late.promise;
    const nudge = store.refreshQueue(["w-1"], true);
    client.onQueue = async () => ({ ok: false, code: "not_ready", message: "taking over" });
    const person = store.refreshQueue();
    late.resolve({ tasks: [waiting], holds: [], at: 6 });
    await Promise.all([nudge, person]);
    expect(store.getState().workNotice).toContain("taking over");

    store.dismissLayer();
    await store.markDone("w-1");
    client.onQueue = async () => ({ tasks: [waiting], holds: [], at: 7 });
    await store.refreshQueue(["w-1"], true);
    expect(store.getState().workNotice).toContain("starting");
    await store.refreshQueue();
    expect(store.getState().workNotice).toBeNull();
  });

  test("a read that fails with the screen closed leaves no loading view behind", async () => {
    const client = new ScriptedClient();
    client.onQueue = async () => {
      throw new RequestFailure("timeout", "queue timed out");
    };
    const store = new Store(client);
    store.openWork();
    store.dismissLayer();
    fake.settle(store);
    await drain();
    expect(store.getState().work).toBe(false);
    expect(store.getState().queueView?.kind).not.toBe("loading");
  });

  test("a nudge while the tab is hidden reads nothing; showing it on a live socket reads the whole queue once", async () => {
    const client = new ScriptedClient();
    const store = await loaded(client);
    const detach = store.attach();
    await drain();
    const asked = client.queueRequests.length;
    try {
      setVisibility("hidden");
      client.nudge({ at: 2, tasks: ["w-1"] });
      client.nudge({ at: 3 });
      await drain();
      expect(client.queueRequests).toHaveLength(asked);
    } finally {
      setVisibility("visible");
    }
    await until(() => client.queueRequests.length === asked + 1, "the catch-up read");
    expect(client.queueRequests.at(-1)).toEqual({});
    expect(client.shownAfter).toHaveLength(1);
    expect(client.shownAfter[0]).toBeLessThan(Infinity);

    // Caught up: showing it again with nothing missed reads nothing more.
    setVisibility("hidden");
    setVisibility("visible");
    await drain();
    expect(client.queueRequests).toHaveLength(asked + 1);
    detach();
  });

  test("a resume that re-dials leaves the catch-up to the reopen; a tab never seen hidden counts as hidden long", async () => {
    const client = new ScriptedClient();
    const store = await loaded(client);
    const detach = store.attach();
    await drain();
    const asked = client.queueRequests.length;
    setVisibility("visible");
    await drain();
    expect(client.shownAfter).toEqual([Infinity]);

    client.onShown = async () => "redialed";
    setVisibility("hidden");
    client.nudge({ at: 2 });
    setVisibility("visible");
    await drain();
    expect(client.queueRequests).toHaveLength(asked);
    // The reopen reads it whole, as it does after any drop.
    client.emit({ status: "retrying" });
    client.emit({ status: "open" });
    await until(() => client.queueRequests.length === asked + 1, "the reopen's read");
    detach();
  });

  test("a tab hidden again before its resume's pong keeps what it missed for the next show", async () => {
    const client = new ScriptedClient();
    const store = await loaded(client);
    const detach = store.attach();
    await drain();
    const asked = client.queueRequests.length;
    const pong = Promise.withResolvers<ResumeOutcome>();
    client.onShown = () => pong.promise;
    setVisibility("hidden");
    client.nudge({ at: 2 });
    setVisibility("visible");
    setVisibility("hidden");
    pong.resolve("live");
    await drain();
    expect(client.queueRequests).toHaveLength(asked);

    client.onShown = async () => "live";
    setVisibility("visible");
    await until(() => client.queueRequests.length === asked + 1, "the catch-up on the next show");
    detach();
  });

  const junk = { taskId: "j-1", version: 1, reason: "unopenable" };
  const old = { taskId: "j-2", version: 4, reason: "malformed" };

  test("unreadable records come with the queue; clearing discards each at its version, then reads the whole queue", async () => {
    const client = new ScriptedClient();
    client.onQueue = async () => ({ tasks: [waiting], holds: [], unreadable: [junk, old], at: 1 });
    const store = new Store(client);
    store.openWork();
    await until(() => store.getState().queueView?.kind === "ok", "the queue read");
    expect(deriveWork(store.getState(), Date.now()).unreadable).toStartWith("2 unreadable records hold queue slots");

    // One already gone by the time it is asked for is what was asked for.
    client.onDiscard = async ({ taskId }) =>
      taskId === "j-2" ? { ok: false, code: "task_not_found", message: "gone" } : { taskId };
    client.onQueue = async () => ({ tasks: [waiting], holds: [], at: 2 });
    await store.discardUnreadable();
    expect(client.discards).toEqual([
      { taskId: "j-1", version: 1 },
      { taskId: "j-2", version: 4 },
    ]);
    expect(client.queueRequests.at(-1)).toEqual({});
    expect(store.getState().workNotice).toBeNull();
    expect(store.getState().discarding).toBe(false);
    expect(deriveWork(store.getState(), Date.now()).unreadable).toBeNull();
  });

  test("a discard refused because the record changed stops there and says so; the re-read shows what is left", async () => {
    const client = new ScriptedClient();
    client.onQueue = async () => ({ tasks: [], holds: [], unreadable: [junk, old], at: 1 });
    const store = new Store(client);
    store.openWork();
    await until(() => store.getState().queueView?.kind === "ok", "the queue read");

    client.onDiscard = async () => ({ ok: false, code: "conflict", message: "moved" });
    client.onQueue = async () => ({ tasks: [], holds: [], unreadable: [{ ...junk, version: 2 }, old], at: 2 });
    await store.discardUnreadable();
    expect(client.discards).toHaveLength(1);
    expect(store.getState().workNotice).toBe("The task changed while this was on its way; try again.");
    expect(store.getState().queueView).toMatchObject({ unreadable: [{ taskId: "j-1", version: 2 }, old] });
  });

  test("a named id gone from the store is dropped from the screen, one the leader was not asked about is kept", async () => {
    const client = new ScriptedClient();
    const store = await loaded(client);
    client.onQueue = async () => ({ tasks: [running], holds: [], at: 3 });
    client.onGetTask = async () => ({ ok: true, task: null });
    await store.refreshQueue(["w-1"], true);
    expect(store.getState().queueView).toMatchObject({ kind: "ok", tasks: [{ id: "r-1" }] });
  });

  test("a nudge-driven read answered not_ready is ignored; one the person asked for is worded", async () => {
    const client = new ScriptedClient();
    const store = await loaded(client);
    client.onQueue = async () => ({ ok: false, code: "not_ready", message: "taking over" });
    await store.refreshQueue(["w-1"], true);
    expect(store.getState().workNotice).toBeNull();
    await store.refreshQueue();
    expect(store.getState().workNotice).toContain("taking over");
  });

  test("with the screen closed a verified leader's nudge still keeps the Queue chip's attention dot current", async () => {
    const client = new ScriptedClient();
    const stuck: Task = { ...running, id: "s-1", state: "needs-input", escalated: true };
    client.onQueue = async () => ({ tasks: [running], holds: [], at: 1 });
    const store = new Store(client);
    const detach = store.attach();
    await until(() => store.getState().queueView?.kind === "ok", "the read on attach");
    expect(store.getState().work).toBe(false);
    expect(deriveView(store.getState(), Date.now()).workAttention).toBe(false);

    client.onQueue = async () => ({ tasks: [stuck, running], holds: [], at: 2 });
    client.nudge({ at: 2, tasks: ["s-1"] });
    await until(() => deriveView(store.getState(), Date.now()).workAttention, "the dot");

    // A failed background read says nothing on a screen nobody is looking at.
    client.onQueue = async () => {
      throw new RequestFailure("timeout", "queue timed out");
    };
    client.nudge({ at: 3 });
    await drain();
    expect(store.getState().workNotice).toBeNull();
    expect(deriveView(store.getState(), Date.now()).workAttention).toBe(true);
    detach();
  });

  test("with no verified leader and the screen closed, nothing is read", async () => {
    const client = new ScriptedClient({ scheduler: { kind: "none" } });
    const store = new Store(client);
    const detach = store.attach();
    client.nudge({ at: 2 });
    await drain();
    expect(client.queueRequests).toEqual([]);
    detach();
  });
});

describe("the screen debounce's reveal", () => {
  let timers: ReturnType<typeof captureTimers>;
  let fake: ReturnType<typeof fakeHistory>;

  beforeEach(() => {
    timers = captureTimers();
    fake = fakeHistory();
  });

  afterEach(() => {
    timers.restore();
    fake.restore();
  });

  const settling = (since: number): Task => ({ ...QUEUED, id: "s-1", state: "needs-input", needsInputSince: since });
  const revealDelay = (): number | undefined => timers.delays().find((ms) => ms > 15_000 && ms < 25_000);

  async function open(client: ScriptedClient, tasks: readonly Task[], at: number): Promise<Store> {
    client.onQueue = async () => ({ tasks, holds: [], at });
    const store = new Store(client);
    store.openWork();
    await until(() => store.getState().queueView?.kind === "ok", "the queue read");
    return store;
  }

  test("a settling task arms one timer for its crossing, which notifies subscribers with no other change", async () => {
    // 10 s into the stay on the leader's clock: 20 s (+ slack) to go, whatever the device's.
    const store = await open(new ScriptedClient(), [settling(1_000_000)], 1_010_000);
    expect(revealDelay()).toBeGreaterThan(19_000);
    expect(revealDelay()).toBeLessThan(21_000);
    const before = store.getState().queueView;
    let notified = 0;
    store.subscribe(() => {
      notified += 1;
    });
    const delay = revealDelay();
    if (delay === undefined) throw new Error("no timer");
    timers.fire(delay);
    expect(notified).toBe(1);
    const after = store.getState().queueView;
    expect(after).not.toBe(before);
    expect(after).toEqual(before);
    // The point of waking them: at that time the task is under Needs you, and a moment before it is not.
    const titlesAt = (now: number): string[] =>
      deriveWork(store.getState(), now).sections.map((section) => section.title);
    expect(titlesAt(Date.now() + delay - 1_000)).toEqual(["Running"]);
    expect(titlesAt(Date.now() + delay)).toEqual(["Needs you"]);
  });

  test("a newer reply re-arms it rather than stacking a second", async () => {
    const client = new ScriptedClient();
    const store = await open(client, [settling(1_000_000)], 1_010_000);
    client.onQueue = async () => ({ tasks: [settling(1_000_000)], holds: [], at: 1_015_000 });
    await store.refreshQueue();
    expect(timers.delays().filter((ms) => ms > 10_000 && ms < 25_000)).toHaveLength(1);
  });

  test("nothing settling arms nothing", async () => {
    const client = new ScriptedClient();
    await open(client, [{ ...QUEUED, id: "r-1", state: "running" }, settling(1_000_000 - 60_000)], 1_010_000);
    expect(revealDelay()).toBeUndefined();
    const question: Task = { ...settling(1_000_000), inputReason: "question" };
    await open(client, [question], 1_010_000);
    expect(revealDelay()).toBeUndefined();
  });
});

describe("requiring traits", () => {
  const exclave = (id: string, traits: readonly string[]): ExclaveInfo => ({
    id,
    authOk: true,
    accountId: `acct-${id}`,
    email: `${id}@acme.dev`,
    extraUsageEnabled: null,
    skills: [],
    traits,
  });
  const clones = (exclaveId: string): Machine["repos"] => [
    { name: "app", path: "/r/app", defaultBranch: "main", origin: ORIGIN, exclave: exclaveId },
  ];
  /** dev-a leads and has atlas on its one exclave; dev-b has gpu. */
  const tracing = (capabilities: string[] = [CAPABILITIES.traits]): ScriptedClient =>
    new ScriptedClient({
      machines: [
        autoMachine("dev-a", { capabilities, exclaves: [exclave("a", ["atlas"])], repos: clones("a") }),
        autoMachine("dev-b", { exclaves: [exclave("b", ["gpu"])], repos: clones("b") }),
      ],
    });
  const form = { ...DEFAULT_FORM, prompt: "fix it" };

  test("a plain form writes no requires; a required one is written as named, then cleared with the task", async () => {
    const plain = tracing();
    await new Store(plain, form).spawn();
    expect(firstCreate(plain).spec).not.toHaveProperty("requires");

    const client = tracing();
    const store = new Store(client, { ...form, requires: ["atlas"] });
    await store.spawn();
    expect(firstCreate(client).spec.requires).toEqual(["atlas"]);
    expect(store.getState().form.requires).toEqual([]);
  });

  test("a leader that does not advertise traits is refused before anything is written, and the form keeps them", async () => {
    const client = tracing([]);
    const store = new Store(client, { ...form, requires: ["atlas"] });
    await store.spawn();
    expect(client.creates).toEqual([]);
    expect(store.getState().verdict).toMatchObject({ kind: "unqueued", mayHaveLanded: false });
    expect(store.getState().form.requires).toEqual(["atlas"]);
  });

  test("a name no machine declares is refused with the ones that exist", async () => {
    const client = tracing();
    const store = new Store(client, { ...form, requires: ["atlsa"] });
    await store.spawn();
    expect(client.creates).toEqual([]);
    const { verdict } = store.getState();
    if (verdict === null) throw new Error("no verdict");
    expect(describeVerdict(verdict, [], {}, 0, null).body).toContain(
      "no machine declares the trait atlsa — known: atlas, gpu",
    );
  });

  test("traits no reachable exclave carries together could never place, and are refused", async () => {
    const client = tracing();
    const split = new Store(client, { ...form, requires: ["atlas", "gpu"] });
    await split.spawn();
    expect(client.creates).toEqual([]);
    const { verdict } = split.getState();
    if (verdict === null) throw new Error("no verdict");
    expect(describeVerdict(verdict, [], {}, 0, null).body).toContain("no exclave this task can reach carries");

    const pinned = tracing();
    const pinnedStore = new Store(pinned, { ...form, machine: "dev-b", requires: ["atlas"] });
    await pinnedStore.spawn();
    expect(pinned.creates).toEqual([]);
    const pinnedVerdict = pinnedStore.getState().verdict;
    if (pinnedVerdict === null) throw new Error("no verdict");
    // The reachability check fired, not the pin, repo or gate checks: it names the holder as pinned elsewhere.
    expect(describeVerdict(pinnedVerdict, [], {}, 0, null).body).toContain("atlas is on");
    expect(describeVerdict(pinnedVerdict, [], {}, 0, null).body).toContain("(pinned elsewhere)");
    // Pinned to the machine that has it, it places.
    const ok = tracing();
    await new Store(ok, { ...form, machine: "dev-a", requires: ["atlas"] }).spawn();
    expect(firstCreate(ok).spec).toMatchObject({ pin: { deviceId: "dev-a" }, requires: ["atlas"] });
  });

  test("a held task is checked against the leader when sent, not when held", async () => {
    const old = tracing([]);
    old.emit({ status: "retrying", registrySettled: false });
    const store = new Store(old, { ...form, requires: ["atlas"] });
    store.attach();
    await store.spawn();
    expect(store.getState().held).toHaveLength(1);
    old.emit({ status: "open", registrySettled: true });
    await until(() => store.getState().held[0]?.failure !== null, "the send-time check");
    expect(store.getState().held[0]?.failure).toContain("can't route on traits");
    expect(old.creates).toEqual([]);

    const current = tracing();
    current.emit({ status: "retrying", registrySettled: false });
    const sent = new Store(current, { ...form, requires: ["atlas"] });
    sent.attach();
    await sent.spawn();
    current.emit({ status: "open", registrySettled: true });
    await until(() => current.creates.length === 1, "the held send");
    expect(firstCreate(current).spec.requires).toEqual(["atlas"]);
  });

  test("ticking a trait toggles it, at most four, and re-asks the preview with it only for a leader that takes it", async () => {
    const client = tracing();
    const store = new Store(client, form);
    store.toggleRequires("atlas");
    await until(() => client.previews.some((request) => "requires" in request), "a preview carrying requires");
    expect(client.previews.at(-1)).toMatchObject({ requires: ["atlas"] });
    store.toggleRequires("atlas");
    expect(store.getState().form.requires).toEqual([]);
    for (const trait of ["a", "b", "c", "d", "e"]) store.toggleRequires(trait);
    expect(store.getState().form.requires).toEqual(["a", "b", "c", "d"]);

    const old = tracing([]);
    const older = new Store(old, form);
    older.toggleRequires("atlas");
    await drain();
    expect(old.previews.every((request) => !("requires" in request))).toBe(true);
  });

  test("the tile appears only when the fleet declares a trait or the form holds one, and picking is off for an old leader", () => {
    const none = new Store(new ScriptedClient(), form);
    expect(deriveView(none.getState(), 0).requiresTile).toBeNull();

    const current = new Store(tracing(), form);
    const view = deriveView(current.getState(), 0);
    expect(view.requiresTile).toMatchObject({ label: "REQUIRES", value: "Any" });
    expect(view.requires.choices).toEqual([
      { name: "atlas", holders: "dev-a", selected: false, disabled: false },
      { name: "gpu", holders: "dev-b", selected: false, disabled: false },
    ]);

    const old = new Store(tracing([]), { ...form, requires: ["atlas"] });
    const oldView = deriveView(old.getState(), 0);
    expect(oldView.requires.note).toContain("can't route on traits");
    // A held pick can still be unticked; a new one cannot be added.
    expect(oldView.requires.choices.map((c) => [c.name, c.selected, c.disabled])).toEqual([
      ["atlas", true, false],
      ["gpu", false, true],
    ]);

    const stale = new Store(tracing(), { ...form, requires: ["gone"] });
    expect(deriveView(stale.getState(), 0).requires.choices[0]).toEqual({
      name: "gone",
      holders: "no machine declares it",
      selected: true,
      disabled: false,
    });
  });
});

describe("pinning a task", () => {
  const home = (id: string, accountId: string | null): ExclaveInfo => ({
    id,
    authOk: accountId !== null,
    accountId,
    email: `${id}@acme.dev`,
    extraUsageEnabled: null,
    skills: [],
  });
  const clone = (exclave: string): Machine["repos"] => [
    { name: "app", path: "/r/app", defaultBranch: "main", origin: ORIGIN, exclave },
  ];
  /** dev-a leads and advertises the account pin; dev-b is signed in to another account. */
  const pinning = (capabilities: string[] = [CAPABILITIES.pinAccount]): ScriptedClient =>
    new ScriptedClient({
      machines: [
        autoMachine("dev-a", { capabilities, exclaves: [home("work", "acct-w")], repos: clone("work") }),
        autoMachine("dev-b", { exclaves: [home("home", "acct-h")], repos: clone("home") }),
      ],
    });
  const form = { ...DEFAULT_FORM, prompt: "fix it" };

  test("a plain form writes no pin", async () => {
    const client = pinning();
    await new Store(client, form).spawn();
    expect(firstCreate(client).spec).not.toHaveProperty("pin");
  });

  test("a machine pin and an account pin go into the spec as ids, and nothing else", async () => {
    const client = pinning();
    await new Store(client, { ...form, machine: "dev-b" }).spawn();
    expect(firstCreate(client).spec.pin).toEqual({ deviceId: "dev-b" });

    const both = pinning();
    await new Store(both, { ...form, machine: "dev-a", account: "acct-w" }).spawn();
    expect(firstCreate(both).spec.pin).toEqual({ deviceId: "dev-a", account: "acct-w" });
  });

  test("an account's name and email stay out of the spec: the pin carries the id", async () => {
    const client = pinning();
    Object.defineProperty(client, "accountsNamed", { value: true });
    client.accountStoreKey = async () => "account:k-w";
    client.getAccountRecord = async (recordKey) => ({ ok: true, key: recordKey, version: 0, entry: null });
    client.putAccountAlias = async (accountId, name, version) => {
      const record = accountRecord(accountId, name, version + 1);
      if (record === null) throw new Error("bad record");
      return { ok: true, key: "account:k-w", record };
    };
    const store = new Store(client, { ...form, account: "acct-w" });
    expect(await store.renameAccount("acct-w", "Secret Name")).toBe(true);
    // Both names are display state, so a leak into the spec would be a copy of what the form shows.
    expect(store.getState().accounts.aliases).toEqual({ "acct-w": "Secret Name" });
    expect(deriveView(store.getState(), Date.now()).machineAccountTile.value).toBe("Secret Name");

    await store.spawn();
    const sealed = JSON.stringify(firstCreate(client).spec);
    expect(sealed).toContain("acct-w");
    expect(sealed).not.toContain("Secret Name");
    expect(sealed).not.toContain("work@acme.dev");
  });

  test("an account pin the leader can't take is refused before anything is written", async () => {
    const client = pinning([]);
    const store = new Store(client, { ...form, account: "acct-w" });
    await store.spawn();
    expect(client.creates).toEqual([]);
    expect(store.getState().verdict).toMatchObject({ kind: "unqueued", mayHaveLanded: false });
    const { verdict } = store.getState();
    if (verdict === null) throw new Error("no verdict");
    expect(describeVerdict(verdict, [], {}, 0, null).body).toContain("update seanced");
  });

  test("an account pin with the relay down is held, and checked against the leader when sent", async () => {
    const client = pinning([]);
    client.emit({ status: "retrying", registrySettled: false });
    const store = new Store(client, { ...form, account: "acct-w" });
    store.attach();
    await store.spawn();
    expect(store.getState().held).toHaveLength(1);

    client.emit({ status: "open", registrySettled: true });
    await until(() => store.getState().held[0]?.failure !== null, "the send-time check");
    expect(store.getState().held[0]?.failure).toContain("doesn't take account pins");
    expect(client.creates).toEqual([]);
  });

  test("an account no machine is signed in to is refused, and the form keeps its pin", async () => {
    const client = pinning();
    const store = new Store(client, { ...form, account: "acct-gone" });
    await store.spawn();
    expect(client.creates).toEqual([]);
    expect(store.getState().verdict).toMatchObject({ kind: "unqueued", mayHaveLanded: false });
    expect(store.getState().form.account).toBe("acct-gone");
  });

  test("a machine that leaves the registry resets the machine pick and keeps the account", () => {
    const client = pinning();
    const store = new Store(client, { ...form, machine: "dev-b", account: "acct-w" });
    const detach = store.attach();
    client.emit({ machines: client.relay.machines.filter((m) => m.deviceId !== "dev-b") });
    expect(store.getState().form).toMatchObject({ machine: null, account: "acct-w" });
    detach();
  });

  test("picking either side drops a repo the new scope doesn't hold; an account pick never moves the machine", () => {
    const client = pinning();
    const store = new Store(client, { ...form, repo: ORIGIN, machine: "dev-b" });
    store.pickAccount("acct-w");
    // acct-w is signed in on dev-a only, so dev-b's clone is out of scope for the pair.
    expect(store.getState().form).toMatchObject({ repo: null, machine: "dev-b", account: "acct-w" });
    store.pickAccount(null);
    store.pickMachine(null);
    expect(store.getState().form).toMatchObject({ machine: null, account: null });
  });

  test("the machine leads: picking one the account isn't signed in on resets the account to Auto", () => {
    const client = pinning();
    const store = new Store(client, { ...form, account: "acct-w" });
    store.pickMachine("dev-a");
    expect(store.getState().form).toMatchObject({ machine: "dev-a", account: "acct-w" });
    store.pickMachine("dev-b");
    expect(store.getState().form).toMatchObject({ machine: "dev-b", account: null });
  });
});

describe("authoring a task from the auto form", () => {
  let timers: ReturnType<typeof captureTimers>;
  let fake: ReturnType<typeof fakeHistory>;

  beforeEach(() => {
    timers = captureTimers();
    fake = fakeHistory();
  });

  afterEach(() => {
    timers.restore();
    fake.restore();
  });

  /** A leader that advertises the done report, as a seanced of this version does. */
  const reporting = (): ScriptedClient =>
    new ScriptedClient({
      machines: [autoMachine("dev-a", { capabilities: [CAPABILITIES.reportedDone] }), autoMachine("dev-b")],
    });
  const form = { ...DEFAULT_FORM, prompt: "fix it" };

  test("deps go into the spec, with no `until` unless it was changed, and then reset", async () => {
    const client = new ScriptedClient();
    const store = new Store(client, {
      ...form,
      after: [{ task: "base", after: "merged" }],
    });
    await store.spawn();

    expect(firstCreate(client).spec).toMatchObject({
      client: "pwa",
      prompt: "fix it",
      deps: [{ task: "base", after: "merged" }],
    });
    expect(firstCreate(client).spec).not.toHaveProperty("until");
    // What belongs to the task just stored is cleared.
    expect(store.getState().form).toMatchObject({ after: [], until: "merged" });
  });

  test("a plain form writes none of the authoring fields", async () => {
    const client = new ScriptedClient();
    await new Store(client, form).spawn();
    for (const field of ["deps", "batch", "until", "linear"])
      expect(firstCreate(client).spec).not.toHaveProperty(field);
  });

  test("settling on the done report appends the instruction, writes `until`, and resets to merged", async () => {
    const client = reporting();
    const store = new Store(client, { ...form, until: "reported" });
    await store.spawn();
    expect(firstCreate(client).spec).toMatchObject({ until: "reported", prompt: withReportInstruction("fix it") });
    expect(store.getState().form.until).toBe("merged");
    expect(store.getState().form.prompt).toBe("");
  });

  test("a leader that does not advertise the report is refused client-side, for `until` and for a done edge", async () => {
    for (const change of [{ until: "reported" }, { after: [{ task: "base", after: "done" }] }] as const) {
      const client = new ScriptedClient();
      const store = new Store(client, { ...form, ...change });
      await store.spawn();
      expect(client.creates).toHaveLength(0);
      expect(store.getState().verdict).toMatchObject({ kind: "unqueued", mayHaveLanded: false });
      expect(store.getState().form.prompt).toBe("fix it");
    }
    // The same edge at "opened" is understood by any leader.
    const client = new ScriptedClient();
    await new Store(client, { ...form, after: [{ task: "base", after: "opened" }] }).spawn();
    expect(client.creates).toHaveLength(1);
  });

  test("settling on the report needs a prompt to carry the instruction, and room for it", async () => {
    const empty = reporting();
    const bare = new Store(empty, { ...form, prompt: "  ", until: "reported" });
    await bare.spawn();
    expect(empty.creates).toHaveLength(0);
    expect(bare.getState().verdict).toMatchObject({ kind: "unqueued" });

    const full = reporting();
    // Fits on its own; the appended instruction is what pushes it over.
    const prompt = "x".repeat(TASK_REQUEST_LIMITS.prompt - 1);
    const long = new Store(full, { ...form, prompt, until: "reported" });
    await long.spawn();
    expect(full.creates).toHaveLength(0);
    expect(long.getState().verdict).toMatchObject({ kind: "unqueued", mayHaveLanded: false });
    expect(long.getState().form.prompt).toBe(prompt);
  });

  test("an edge on a task replaces the one held, and sixteen is the most", () => {
    const store = new Store(new ScriptedClient(), form);
    store.addAfter("a", "opened");
    store.addAfter("a", "merged");
    expect(store.getState().form.after).toEqual([{ task: "a", after: "merged" }]);
    for (let i = 0; i < 20; i += 1) store.addAfter(`t-${i}`, "opened");
    expect(store.getState().form.after).toHaveLength(TASK_SPEC_LIMITS.deps);
    // Full, a held edge can still change.
    store.addAfter("a", "opened");
    expect(store.getState().form.after.find((dep) => dep.task === "a")?.after).toBe("opened");
    store.removeAfter("a");
    expect(store.getState().form.after.some((dep) => dep.task === "a")).toBe(false);
  });

  test("opening the After sheet reads the queue; other sheets do not", async () => {
    const client = new ScriptedClient();
    const store = new Store(client, form);
    store.openSheet("modelEffort");
    await drain();
    expect(client.queueRequests).toHaveLength(0);
    store.openSheet("after");
    await until(() => store.getState().queueView?.kind === "ok", "the queue read");
    expect(client.queueRequests).toHaveLength(1);
  });

  test("following up from the queue closes it and its verdict, and lands on the auto form waiting on that task", async () => {
    const client = new ScriptedClient();
    const { store, created } = await followedAndListed(client);
    expect(store.getState().work).toBe(true);
    expect(fake.index()).toBe(2);

    store.followUp("base");
    fake.settle(store);
    expect(fake.index()).toBe(0);
    expect(store.getState()).toMatchObject({ work: false, verdict: null, workNotice: null });
    expect(store.getState().form).toMatchObject({ after: [{ task: "base", after: "opened" }] });
    expect(created.id).not.toBe("base");
  });

  test("following up from the drawer over Fleet closes both, and lands on the form", async () => {
    const { store } = await followedAndListed(new ScriptedClient());
    store.showPrompt();
    fake.settle(store);
    store.openFleet();
    store.openWork();
    expect(fake.index()).toBe(2);

    store.followUp("base");
    fake.settle(store);
    expect(fake.index()).toBe(0);
    expect(store.getState()).toMatchObject({ work: false, fleet: false, verdict: null });
    expect(store.getState().form).toMatchObject({ after: [{ task: "base", after: "opened" }] });
  });

  test("following up where the queue is a column pops nothing, and where the relay is not connected does nothing", () => {
    const wide = new Store(new ScriptedClient(), { ...DEFAULT_FORM, prompt: "keep" });
    wide.setWide(true);
    wide.followUp("base");
    expect(fake.index()).toBe(0);
    expect(wide.getState().form).toMatchObject({
      prompt: "keep",
      after: [{ task: "base", after: "opened" }],
    });

    const away = new Store(new ScriptedClient({ status: "retrying" }), DEFAULT_FORM);
    away.followUp("base");
    expect(away.getState().form).toEqual(DEFAULT_FORM);
  });

  test("a follow-up resets both pickers to auto, and keeps the rest of the form", () => {
    const store = new Store(new ScriptedClient(), {
      ...DEFAULT_FORM,
      prompt: "keep",
      machine: "dev-b",
      account: "acct-w",
    });
    store.followUp("base");
    expect(store.getState().form).toMatchObject({
      machine: null,
      account: null,
      prompt: "keep",
      after: [{ task: "base", after: "opened" }],
    });
  });
});

describe("the fresh worktree choice", () => {
  let timers: ReturnType<typeof captureTimers>;
  let fake: ReturnType<typeof fakeHistory>;

  beforeEach(() => {
    timers = captureTimers();
    fake = fakeHistory();
  });

  afterEach(() => {
    timers.restore();
    fake.restore();
  });

  const OPS = "github.com/acme/ops";
  const twoRepos = (): ScriptedClient =>
    new ScriptedClient({
      machines: [
        autoMachine("dev-a", {
          repos: [
            { name: "app", path: "/r/dev-a/app", defaultBranch: "main", origin: ORIGIN },
            { name: "ops", path: "/r/dev-a/ops", defaultBranch: "main", origin: OPS },
          ],
        }),
      ],
    });

  test("is remembered per repo: picking a repo again brings back the last choice made there", async () => {
    const client = twoRepos();
    const store = new Store(client, { ...DEFAULT_FORM, repo: ORIGIN, prompt: "fix it" });
    store.toggleWorktree();
    expect(deriveView(store.getState(), 0).worktree).toBe(false);

    // A repo never toggled starts from the last choice made anywhere.
    store.selectRepo(OPS);
    expect(deriveView(store.getState(), 0).worktree).toBe(false);
    store.toggleWorktree();
    expect(deriveView(store.getState(), 0).worktree).toBe(true);

    store.selectRepo(ORIGIN);
    expect(deriveView(store.getState(), 0).worktree).toBe(false);
    await store.spawn();
    expect(firstCreate(client).spec).toMatchObject({ repo: ORIGIN, mode: "here" });
    // The routing preview asks with the repo's own choice too.
    expect(client.previews.at(-1)).toMatchObject({ repo: ORIGIN, mode: "here" });

    store.selectRepo(OPS);
    expect(deriveView(store.getState(), 0).worktree).toBe(true);
    await store.spawn();
    expect(client.creates[1]?.spec).toMatchObject({ repo: OPS, mode: "worktree" });
  });

  test("with no repo picked, it belongs to the repo the form resolves to", () => {
    const store = new Store(twoRepos(), { ...DEFAULT_FORM, repo: null });
    store.toggleWorktree();
    expect(store.getState().form.worktreeByRepo).toEqual({ [ORIGIN]: false });
    expect(deriveView(store.getState(), 0).worktree).toBe(false);
  });

  test("a repo toggled past the bound evicts the oldest choice, not the newest", () => {
    const remembered = Object.fromEntries(
      Array.from({ length: WORKTREE_REPOS_MAX }, (_, i) => [`github.com/acme/r${i}`, true]),
    );
    const store = new Store(twoRepos(), { ...DEFAULT_FORM, repo: OPS, worktreeByRepo: remembered });
    store.toggleWorktree();
    const kept = Object.keys(store.getState().form.worktreeByRepo);
    expect(kept).toHaveLength(WORKTREE_REPOS_MAX);
    expect(kept).not.toContain("github.com/acme/r0");
    expect(kept.at(-1)).toBe(OPS);
  });
});

describe("attachments", () => {
  /** A fleet whose verified leader advertises attachments. */
  function capable(): ScriptedClient {
    return new ScriptedClient({
      machines: [autoMachine("dev-a", { capabilities: [CAPABILITIES.attachments] }), autoMachine("dev-b")],
    });
  }

  const file = (name: string, text: string, type = "text/plain"): File => new File([text], name, { type });

  test("are offered only while the verified leader advertises them", () => {
    expect(deriveView(new Store(capable()).getState(), 0).attachments.offered).toBe(true);
    expect(deriveView(new Store(new ScriptedClient()).getState(), 0).attachments.offered).toBe(false);
    const unverified = capable();
    unverified.relay = { ...unverified.relay, scheduler: { kind: "unverified", deviceId: "dev-a", term: 1 } };
    expect(deriveView(new Store(unverified).getState(), 0).attachments.offered).toBe(false);
  });

  const decode = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);
  const stored = (): AttachmentUploaded => ({ ok: true, id: crypto.randomUUID(), hash: "h".repeat(43) });
  const statuses = (store: Store): string[] =>
    deriveView(store.getState(), 0).attachments.files.map((chip) => chip.status);

  /** Uploads that answer only when the test says, each settled through its index. */
  function heldUploads(
    client: ScriptedClient,
  ): (index: number, reply?: AttachmentUploaded | AttachmentRefusal) => void {
    const answers: ((reply: AttachmentUploaded | AttachmentRefusal) => void)[] = [];
    client.onUpload = (_bytes, opts) =>
      new Promise((resolve) => {
        answers.push(resolve);
        opts.signal?.addEventListener("abort", () => resolve({ ok: false, code: "aborted" }));
      });
    return (index, reply = stored()) => {
      const answer = answers[index];
      if (answer === undefined) throw new Error(`no upload ${index}`);
      answer(reply);
    };
  }

  /** Reading a `File` resolves off the microtask queue, so this polls across turns of the loop. */
  async function settled(ready: () => boolean, what: string): Promise<void> {
    for (let turn = 0; turn < 200; turn += 1) {
      if (ready()) return;
      // oxlint-disable-next-line no-await-in-loop -- a poll
      await Bun.sleep(1);
    }
    throw new Error(`never: ${what}`);
  }

  test("upload one at a time as they are added; Queue waits for them, then creates the task with their manifest", async () => {
    const client = capable();
    const release = heldUploads(client);
    const store = new Store(client, { ...DEFAULT_FORM, prompt: "look at these" });
    store.addFiles([file("a.txt", "first"), file("b.png", "second", "image/png")]);
    expect(deriveView(store.getState(), 0).attachments.summary).toBe("2 files · 11 B");
    await settled(() => client.uploads.length === 1, "the first upload, before any Queue press");
    client.uploadOpts[0]?.onProgress?.(45, 100);
    expect(statuses(store)).toEqual(["5 B · 45%", "6 B · waiting"]);
    expect(deriveView(store.getState(), 0).attachments.files[0]?.percent).toBe(45);

    const labels: string[] = [];
    store.subscribe(() => labels.push(deriveView(store.getState(), 0).button.label));
    const spawned = store.spawn();
    expect(deriveView(store.getState(), 0).button).toMatchObject({ label: "Uploading 1/2…", busy: true });
    release(0);
    await settled(() => client.uploads.length === 2, "the second upload");
    expect(statuses(store)).toEqual(["TXT · 5 B", "6 B · 0%"]);
    expect(client.creates).toEqual([]);
    release(1);
    await spawned;

    expect(client.uploads.map(decode)).toEqual(["first", "second"]);
    expect(labels).toContain("Uploading 2/2…");
    const created = firstCreate(client);
    expect(created.spec.attachments?.map(({ name, type, size }) => ({ name, type, size }))).toEqual([
      { name: "a.txt", type: "text/plain", size: 5 },
      { name: "b.png", type: "image/png", size: 6 },
    ]);
    expect(store.getState().verdict?.kind).toBe("queued");
    expect(store.getState().attachments).toEqual([]);
    // The preview is told files ride along, as a flag: never the manifest.
    expect(client.previews.at(-1)).toMatchObject({ attachments: true });
  });

  test("a file pending before a reload uploads once its bytes are back; one whose bytes weren't kept leaves, said so", async () => {
    const client = capable();
    const ref = { id: crypto.randomUUID(), name: "shot.png", type: "image/png", size: 3, hash: "h".repeat(43) };
    const shot = restoredFile(ref, Date.now(), mintFileKey());
    const kept = restoredPending({ key: mintFileKey(), name: "a.txt", type: "text/plain", size: 5 });
    const lost = restoredPending({ key: mintFileKey(), name: "b.txt", type: "text/plain", size: 6 });
    const store = new Store(client, { ...DEFAULT_FORM, prompt: "look" }, [], {
      files: [shot, kept, lost],
      dropped: 1,
    });
    expect(statuses(store)).toEqual(["PNG · 3 B", "5 B · waiting", "6 B · waiting"]);
    // Nothing to send until the bytes are read back.
    await Bun.sleep(5);
    expect(client.uploads).toEqual([]);

    const image = new Blob(["png"], { type: "image/png" });
    store.restoreBytes(
      new Map([
        [shot.key, image],
        [kept.key, new Blob(["first"])],
      ]),
    );
    expect(store.getState().attachments.map((f) => f.name)).toEqual(["shot.png", "a.txt"]);
    // The boot's own drop and this one, in one count.
    expect(store.getState().attachNotice).toBe(notRestoredText(2));
    // The stored file previews again from its kept bytes, and is not uploaded again.
    expect(deriveView(store.getState(), 0).attachments.files[0]?.image).toBe(image);
    await store.spawn();
    expect(client.uploads.map(decode)).toEqual(["first"]);
    expect(firstCreate(client).spec.attachments?.map((r) => r.name)).toEqual(["shot.png", "a.txt"]);
    expect(firstCreate(client).spec.attachments?.[0]).toEqual(ref);
  });

  test("a file restored after a reload queues with the task as stored, never uploaded again", async () => {
    const client = capable();
    const ref = { id: crypto.randomUUID(), name: "shot.png", type: "image/png", size: 6, hash: "h".repeat(43) };
    const store = new Store(client, { ...DEFAULT_FORM, prompt: "look at this" }, [], {
      files: [restoredFile(ref, Date.now())],
      dropped: 1,
    });
    expect(statuses(store)).toEqual(["PNG · 6 B"]);
    // The prompt may name the file that didn't come back.
    expect(store.getState().attachNotice).toBe(notRestoredText(1));
    // No bytes, so no preview: the chip shows its glyph.
    expect(deriveView(store.getState(), 0).attachments.files[0]?.image).toBeNull();
    store.addFiles([file("b.txt", "second")]);
    await settled(() => client.uploads.length === 1, "the new file's upload");
    await store.spawn();
    expect(client.uploads.map(decode)).toEqual(["second"]);
    expect(firstCreate(client).spec.attachments?.[0]).toEqual(ref);
    expect(store.getState().attachments).toEqual([]);
  });

  test("at Queue, a file stored too long ago uploads again if its bytes are here, and fails if restored without them", async () => {
    const client = capable();
    const old = Date.now() - STORED_MAX_AGE_MS - 1;
    const ref = { id: crypto.randomUUID(), name: "old.png", type: "image/png", size: 6, hash: "h".repeat(43) };
    const restored = restoredFile(ref, old);
    // A form left open past the bound: the file's bytes are still held.
    const heldId = crypto.randomUUID();
    const held = {
      ...restoredFile({ ...ref, id: heldId, name: "held.txt" }, old),
      file: new Blob(["held"]),
    };
    const store = new Store(client, { ...DEFAULT_FORM, prompt: "look" }, [], { files: [held, restored], dropped: 0 });
    await store.spawn();
    expect(client.uploads.map(decode)).toEqual(["held"]);
    expect(client.creates).toEqual([]);
    const [again, failed] = store.getState().attachments;
    expect(again?.upload).toMatchObject({ kind: "stored" });
    expect(again?.upload).not.toMatchObject({ id: heldId });
    expect(failed?.upload).toMatchObject({ kind: "failed", code: "stale" });
    // A second press does not send the bytes-less file through an upload that can only fail as unread.
    await store.spawn();
    expect(client.uploads).toHaveLength(1);
    expect(store.getState().attachments[1]?.upload).toMatchObject({ kind: "failed", code: "stale" });
  });

  test("a refused upload shows on its chip and blocks the queue with why; the next Queue press retries only it", async () => {
    const client = capable();
    const store = new Store(client, { ...DEFAULT_FORM, prompt: "go" });
    client.onUpload = async (bytes) =>
      decode(bytes) === "second"
        ? { ok: false, code: "allowance_exhausted", window: "month", retryAfter: 7200 }
        : stored();
    store.addFiles([file("a.txt", "first"), file("b.txt", "second"), file("c.txt", "third")]);
    await settled(() => client.uploads.length === 2 && !statuses(store).some((s) => s.includes("%")), "both uploads");
    // The limit would meet every file after it: the third isn't read, sealed or sent.
    expect(statuses(store)).toEqual(["TXT · 5 B", "Failed: limit reached", "5 B · waiting"]);

    await store.spawn();
    expect(client.uploads.map(decode)).toEqual(["first", "second", "second"]);
    expect(client.creates).toEqual([]);
    const verdict = store.getState().verdict;
    expect(verdict).toMatchObject({ kind: "unqueued", mayHaveLanded: false });
    expect(verdict?.kind === "unqueued" ? verdict.message : "").toContain(
      "30-day allowance is spent. Try again in 2 hours",
    );
    expect(store.getState().spawning).toBe(false);

    expect(statuses(store)[1]).toBe("Failed: limit reached");

    client.uploads.length = 0;
    client.onUpload = async () => stored();
    store.dismissLayer();
    await store.spawn();
    expect(client.uploads.map(decode)).toEqual(["second", "third"]);
    expect(firstCreate(client).spec.attachments?.map((ref) => ref.name)).toEqual(["a.txt", "b.txt", "c.txt"]);
  });

  test("removing a file mid-upload aborts it and the next starts; remove locks only once the create is out", async () => {
    const client = capable();
    const release = heldUploads(client);
    const store = new Store(client, { ...DEFAULT_FORM, prompt: "go" });
    store.addFiles([file("a.txt", "first"), file("b.txt", "second")]);
    await settled(() => client.uploads.length === 1, "the first upload");
    const spawned = store.spawn();
    // Waiting on uploads, a file can still go.
    expect(deriveView(store.getState(), 0).attachments).toMatchObject({ addLocked: true, removeLocked: false });
    store.removeFile(store.getState().attachments[0]?.key ?? "");
    expect(client.uploadOpts[0]?.signal?.aborted).toBe(true);
    await settled(() => client.uploads.length === 2, "the next file's upload");
    expect(store.getState().attachments.map((f) => f.name)).toEqual(["b.txt"]);

    let answerCreate: (reply: TaskCreated) => void = () => {};
    client.onCreate = () =>
      new Promise((resolve) => {
        answerCreate = resolve;
      });
    release(1);
    await settled(() => client.creates.length === 1, "the create");
    expect(deriveView(store.getState(), 0).attachments.removeLocked).toBe(true);
    store.removeFile(store.getState().attachments[0]?.key ?? "");
    expect(store.getState().attachments.map((f) => f.name)).toEqual(["b.txt"]);
    answerCreate({ ok: true, landedEarlier: false });
    await spawned;
    expect(firstCreate(client).spec.attachments?.map((ref) => ref.name)).toEqual(["b.txt"]);
    expect(store.getState().attachments).toEqual([]);
  });

  test("with files the prompt takes the lower bound, refused before the Queue press waits on any upload", async () => {
    const client = capable();
    heldUploads(client);
    const store = new Store(client, { ...DEFAULT_FORM, prompt: "x".repeat(ATTACHMENT_LIMITS.prompt + 1) });
    store.addFiles([file("a.txt", "first")]);
    // The upload never answers: a wait on it would never return.
    await store.spawn();
    expect(client.creates).toEqual([]);
    const verdict = store.getState().verdict;
    expect(verdict?.kind === "unqueued" ? verdict.message : "").toContain(
      `at most ${ATTACHMENT_LIMITS.prompt} beside attached files`,
    );
  });

  const incapable = { machines: [autoMachine("dev-a"), autoMachine("dev-b")] };

  test("a leader that stops taking files mid-upload cuts the upload and no task is created", async () => {
    const client = capable();
    const release = heldUploads(client);
    const store = new Store(client, { ...DEFAULT_FORM, prompt: "go" });
    const detach = store.attach();
    store.addFiles([file("a.txt", "first")]);
    await settled(() => client.uploads.length === 1, "the upload");
    const spawned = store.spawn();
    client.emit(incapable);
    expect(client.uploadOpts[0]?.signal?.aborted).toBe(true);
    // The abort answers `aborted`: the file is back in line, so the press ends on its own branch.
    release(0);
    await spawned;
    expect(client.creates).toEqual([]);
    expect(store.getState().spawning).toBe(false);
    expect(store.getState().verdict).toMatchObject({ kind: "unqueued", mayHaveLanded: false });
    expect(store.getState().attachments).toHaveLength(1);
    detach();
  });

  test("a file that stored just as the leader stopped taking files is not sent: the check after the wait refuses", async () => {
    const client = capable();
    // Ignores the abort, as a PUT that had already landed does.
    const answers: ((reply: AttachmentUploaded) => void)[] = [];
    client.onUpload = () =>
      new Promise((resolve) => {
        answers.push(resolve);
      });
    const store = new Store(client, { ...DEFAULT_FORM, prompt: "go" });
    const detach = store.attach();
    store.addFiles([file("a.txt", "first")]);
    await settled(() => client.uploads.length === 1, "the upload");
    const spawned = store.spawn();
    client.emit(incapable);
    answers[0]?.(stored());
    await spawned;
    expect(client.creates).toEqual([]);
    const verdict = store.getState().verdict;
    expect(verdict?.kind === "unqueued" ? verdict.message : "").toContain("doesn't take attachments yet");
    expect(store.getState().spawning).toBe(false);
    detach();
  });

  test("a dropped socket does not cut an upload; the press goes on once the socket is back", async () => {
    const client = capable();
    const release = heldUploads(client);
    const store = new Store(client, { ...DEFAULT_FORM, prompt: "go" });
    const detach = store.attach();
    store.addFiles([file("a.txt", "first")]);
    await settled(() => client.uploads.length === 1, "the upload");
    const spawned = store.spawn();
    client.emit({ status: "retrying", registrySettled: false });
    expect(client.uploadOpts[0]?.signal?.aborted).toBe(false);
    client.emit({ status: "open", registrySettled: true });
    release(0);
    await spawned;
    expect(client.uploads).toHaveLength(1);
    expect(client.creates).toHaveLength(1);
    detach();
  });

  test("a socket that drops between two files doesn't end the press: the next starts once it is back", async () => {
    const client = capable();
    const release = heldUploads(client);
    const store = new Store(client, { ...DEFAULT_FORM, prompt: "go" });
    const detach = store.attach();
    store.addFiles([file("a.txt", "first"), file("b.txt", "second")]);
    await settled(() => client.uploads.length === 1, "the first upload");
    const spawned = store.spawn();
    client.emit({ status: "retrying", registrySettled: false });
    release(0);
    await settled(() => statuses(store)[0] === "TXT · 5 B", "the first stored");
    await drain();
    // No upload starts while the leader can't be checked, and the press waits rather than giving up.
    expect(client.uploads).toHaveLength(1);
    expect(store.getState().spawning).toBe(true);
    expect(deriveView(store.getState(), 0).button).toMatchObject({ label: "Reconnecting…", busy: true });
    client.emit({ status: "open", registrySettled: true });
    await settled(() => client.uploads.length === 2, "the second upload");
    release(1);
    await spawned;
    expect(firstCreate(client).spec.attachments?.map((ref) => ref.name)).toEqual(["a.txt", "b.txt"]);
    detach();
  });

  test("an upload that ends while the socket is down waits for it before the create", async () => {
    const client = capable();
    const release = heldUploads(client);
    const store = new Store(client, { ...DEFAULT_FORM, prompt: "go" });
    const detach = store.attach();
    store.addFiles([file("a.txt", "first")]);
    await settled(() => client.uploads.length === 1, "the upload");
    const spawned = store.spawn();
    client.emit({ status: "retrying", registrySettled: false });
    release(0);
    await settled(() => statuses(store)[0] === "TXT · 5 B", "stored");
    await drain();
    expect(client.creates).toEqual([]);
    expect(store.getState().verdict).toBeNull();
    client.emit({ status: "open", registrySettled: true });
    await spawned;
    expect(client.creates).toHaveLength(1);
    detach();
  });

  test("a socket that stays down past the wait ends the press, saying files upload once connected", async () => {
    const client = capable();
    const release = heldUploads(client);
    const store = new Store(client, { ...DEFAULT_FORM, prompt: "go" });
    const detach = store.attach();
    store.addFiles([file("a.txt", "first"), file("b.txt", "second")]);
    await settled(() => client.uploads.length === 1, "the first upload");
    const spawned = store.spawn();
    client.emit({ status: "retrying", registrySettled: false });
    // Fake before the first upload ends: the wait's timer is armed when it does.
    jest.useFakeTimers();
    try {
      release(0);
      await drain();
      jest.advanceTimersByTime(VERIFY_WAIT_MS - 1);
      await drain();
      expect(store.getState().spawning).toBe(true);
      jest.advanceTimersByTime(1);
    } finally {
      jest.useRealTimers();
    }
    await spawned;
    expect(client.uploads).toHaveLength(1);
    expect(client.creates).toEqual([]);
    expect(store.getState().spawning).toBe(false);
    const verdict = store.getState().verdict;
    expect(verdict?.kind === "unqueued" ? verdict.message : "").toContain(
      "Queue again to keep the task on this phone with its files",
    );
    // Pressed again, still down: held with both files, the one already stored kept stored.
    await store.spawn();
    const [entry] = store.getState().held;
    expect(entry?.files.map((f) => [f.name, f.upload.kind])).toEqual([
      ["a.txt", "stored"],
      ["b.txt", "waiting"],
    ]);
    expect(store.getState().attachments).toEqual([]);
    detach();
  });

  test("the file that failed as unreachable goes again when the socket reopens, without a Queue press", async () => {
    const client = capable();
    let reachable = false;
    client.onUpload = async () => (reachable ? stored() : { ok: false, code: "unreachable" });
    const store = new Store(client, { ...DEFAULT_FORM, prompt: "go" });
    const detach = store.attach();
    store.addFiles([file("a.txt", "first"), file("b.txt", "second")]);
    await settled(() => statuses(store)[0] === "Failed: unreachable", "the first fails");
    reachable = true;
    client.emit({ status: "retrying", registrySettled: false });
    client.emit({ status: "open", registrySettled: true });
    await settled(() => statuses(store).every((s) => s.startsWith("TXT")), "both stored");
    expect(client.uploads.map(decode)).toEqual(["first", "first", "second"]);
    detach();
  });

  test("removing the failed file lets the rest go: no chip is left to say why they wait", async () => {
    const client = capable();
    client.onUpload = async (bytes) => (decode(bytes) === "first" ? { ok: false, code: "unauthorized" } : stored());
    const store = new Store(client, { ...DEFAULT_FORM, prompt: "go" });
    store.addFiles([file("a.txt", "first"), file("b.txt", "second"), file("c.txt", "third")]);
    await settled(() => statuses(store)[0] === "Failed: token refused", "the first is refused");
    await drain();
    expect(client.uploads).toHaveLength(1);
    // Another file goes first: the failed chip still stands, so the halt does too.
    store.removeFile(store.getState().attachments[2]?.key ?? "");
    await drain();
    expect(client.uploads).toHaveLength(1);
    store.removeFile(store.getState().attachments[0]?.key ?? "");
    await settled(() => statuses(store)[0] === "TXT · 6 B", "the rest stored");
    expect(client.uploads.map(decode)).toEqual(["first", "second"]);
  });

  test("an upload cut because the leader stopped taking files starts again once one that takes them leads", async () => {
    const client = capable();
    const release = heldUploads(client);
    const store = new Store(client, { ...DEFAULT_FORM, prompt: "go" });
    const detach = store.attach();
    store.addFiles([file("a.txt", "first")]);
    await settled(() => client.uploads.length === 1, "the upload");
    client.emit(incapable);
    await settled(() => statuses(store)[0] === "5 B · pending", "back in line");
    expect(client.uploads).toHaveLength(1);
    client.emit({
      machines: [autoMachine("dev-a", { capabilities: [CAPABILITIES.attachments] }), autoMachine("dev-b")],
    });
    await settled(() => client.uploads.length === 2, "the file tried again");
    release(1);
    await settled(() => statuses(store)[0] === "TXT · 5 B", "stored");
    detach();
  });

  test("an unreachable halt lifts when the socket reopens; a refused pick doesn't lift an allowance halt", async () => {
    const client = capable();
    client.onUpload = async () => ({ ok: false, code: "unreachable" });
    const store = new Store(client, { ...DEFAULT_FORM, prompt: "go" });
    const detach = store.attach();
    store.addFiles([file("a.txt", "first"), file("b.txt", "second")]);
    await settled(
      () => client.uploads.length === 1 && statuses(store)[0]?.startsWith("Failed") === true,
      "the first fails",
    );
    await drain();
    expect(client.uploads).toHaveLength(1);
    client.emit({ status: "retrying", registrySettled: false });
    client.emit({ status: "open", registrySettled: true });
    await settled(() => client.uploads.length === 2, "the second after the reopen");

    const spent = capable();
    spent.onUpload = async () => ({ ok: false, code: "allowance_exhausted", window: "hour", retryAfter: 60 });
    const limited = new Store(spent, { ...DEFAULT_FORM, prompt: "go" });
    limited.addFiles([file("a.txt", "first"), file("b.txt", "second")]);
    await settled(() => spent.uploads.length === 1, "the first is refused");
    await drain();
    limited.addFiles([new File([new Uint8Array(ATTACHMENT_LIMITS.fileBytes + 1)], "big.bin")]);
    await drain();
    expect(spent.uploads).toHaveLength(1);
    detach();
  });

  test("an upload refusal verdict names no file; a retry of a task with files meets the leader's capability again", async () => {
    const client = capable();
    client.onUpload = async () => ({ ok: false, code: "unreachable" });
    const store = new Store(client, { ...DEFAULT_FORM, prompt: "go" });
    store.addFiles([file("secret-name.txt", "first")]);
    await store.spawn();
    const refused = store.getState().verdict;
    expect(refused?.kind === "unqueued" ? refused.message : "").not.toContain("secret-name");

    const again = capable();
    again.onCreate = async () => ({ ok: false, code: "rate_limited" });
    const retrying = new Store(again, { ...DEFAULT_FORM, prompt: "go" });
    const detach = retrying.attach();
    retrying.addFiles([file("a.txt", "first")]);
    await retrying.spawn();
    const verdict = retrying.getState().verdict;
    if (verdict?.kind !== "unqueued") throw new Error("no verdict");
    expect(again.creates).toHaveLength(1);
    again.emit(incapable);
    await retrying.retryEnqueue(verdict);
    expect(again.creates).toHaveLength(1);
    const refusedRetry = retrying.getState().verdict;
    expect(refusedRetry).toMatchObject({ kind: "unqueued", retry: verdict.retry });
    expect(refusedRetry?.kind === "unqueued" ? refusedRetry.message : "").toContain("doesn't take attachments yet");
    // A leader that is only unverified (a re-dial) is not told to update seanced.
    again.emit({ scheduler: { kind: "unverified", deviceId: "dev-a", term: 2 } });
    await retrying.retryEnqueue(verdict);
    expect(again.creates).toHaveLength(1);
    const unverified = retrying.getState().verdict;
    expect(unverified?.kind === "unqueued" ? unverified.message : "").toContain("Couldn't confirm");
    detach();
  });

  test("the lock notice doesn't outlive the press that set it", async () => {
    const client = capable();
    const release = heldUploads(client);
    const store = new Store(client, { ...DEFAULT_FORM, prompt: "go" });
    store.addFiles([file("a.txt", "first")]);
    await settled(() => client.uploads.length === 1, "the upload");
    const spawned = store.spawn();
    store.addFiles([file("b.txt", "second")]);
    expect(store.getState().attachNotice).toContain("once Queue is pressed");
    release(0, { ok: false, code: "unauthorized" });
    await spawned;
    expect(store.getState().attachNotice).toBeNull();
  });

  test("the task is built from the form as it stands after the wait, and checked again", async () => {
    const client = capable();
    const release = heldUploads(client);
    const store = new Store(client, { ...DEFAULT_FORM, prompt: "fix the crash" });
    store.addFiles([file("a.txt", "first")]);
    await settled(() => client.uploads.length === 1, "the upload");
    const spawned = store.spawn();
    store.setPrompt("fix the crash in the login screen");
    release(0);
    await spawned;
    expect(firstCreate(client).spec.prompt).toBe("fix the crash in the login screen");

    // Past the lower bound by then: refused, nothing created, form kept.
    const again = capable();
    const releaseAgain = heldUploads(again);
    const long = new Store(again, { ...DEFAULT_FORM, prompt: "short" });
    long.addFiles([file("a.txt", "first")]);
    await settled(() => again.uploads.length === 1, "the second upload");
    const pressed = long.spawn();
    long.setPrompt("x".repeat(ATTACHMENT_LIMITS.prompt + 1));
    releaseAgain(0);
    await pressed;
    expect(again.creates).toEqual([]);
    expect(long.getState().spawning).toBe(false);
    expect(long.getState().form.prompt).toHaveLength(ATTACHMENT_LIMITS.prompt + 1);
    const verdict = long.getState().verdict;
    expect(verdict?.kind === "unqueued" ? verdict.message : "").toContain("beside attached files");
  });

  test("a second Queue press while waiting is ignored: one task", async () => {
    const client = capable();
    const release = heldUploads(client);
    const store = new Store(client, { ...DEFAULT_FORM, prompt: "go" });
    store.addFiles([file("a.txt", "first")]);
    await settled(() => client.uploads.length === 1, "the upload");
    const first = store.spawn();
    await store.spawn();
    await store.startNow();
    release(0);
    await first;
    expect(client.creates).toHaveLength(1);
  });

  test("removing every file during the wait ends the press with no task", async () => {
    const client = capable();
    heldUploads(client);
    const store = new Store(client, { ...DEFAULT_FORM, prompt: "go" });
    store.addFiles([file("a.txt", "first")]);
    await settled(() => client.uploads.length === 1, "the upload");
    const spawned = store.spawn();
    store.removeFile(store.getState().attachments[0]?.key ?? "");
    await spawned;
    expect(client.creates).toEqual([]);
    expect(store.getState().spawning).toBe(false);
    expect(store.getState().attachNotice).toBe("No files left. Nothing was queued.");
  });

  test("an aborted upload of a file still on the form goes back in line", async () => {
    const client = capable();
    const release = heldUploads(client);
    const store = new Store(client, { ...DEFAULT_FORM, prompt: "go" });
    store.addFiles([file("a.txt", "first")]);
    await settled(() => client.uploads.length === 1, "the upload");
    release(0, { ok: false, code: "aborted" });
    await settled(() => client.uploads.length === 2, "the file tried again");
    release(1);
    await settled(() => statuses(store)[0] === "TXT · 5 B", "stored");
  });

  test("files added once Queue is pressed are refused with a notice", async () => {
    const client = capable();
    const release = heldUploads(client);
    const store = new Store(client, { ...DEFAULT_FORM, prompt: "go" });
    store.addFiles([file("a.txt", "first")]);
    await settled(() => client.uploads.length === 1, "the upload");
    const spawned = store.spawn();
    store.addFiles([file("b.txt", "second")]);
    expect(store.getState().attachments).toHaveLength(1);
    expect(store.getState().attachNotice).toBe("Files can't be added once Queue is pressed.");
    release(0);
    await spawned;
  });

  test("files on the form block the button once the leader stops taking them, and no task is created", async () => {
    const client = capable();
    const store = new Store(client, { ...DEFAULT_FORM, prompt: "go" });
    const detach = store.attach();
    store.addFiles([file("a.txt", "first")]);
    client.emit({ machines: [autoMachine("dev-a"), autoMachine("dev-b")] });
    const view = deriveView(store.getState(), 0);
    expect(view.button).toMatchObject({ label: "Can't attach files", enabled: false });
    expect(view.formStatus).toContain("doesn't take attachments yet");
    await store.spawn();
    expect(client.creates).toEqual([]);
    // Still listed, so they can be removed; removing them frees the form.
    store.removeFile(store.getState().attachments[0]?.key ?? "");
    expect(deriveView(store.getState(), 0).button.enabled).toBe(true);
    detach();
  });

  test("files picked while a re-dial's leader is unverified wait for it, then upload and go", async () => {
    const client = capable();
    const store = new Store(client, { ...DEFAULT_FORM, prompt: "go" });
    const detach = store.attach();
    const term = client.getState().scheduler;
    client.emit({ scheduler: { kind: "unverified", deviceId: "dev-a", term: 2 } });
    store.addFiles([file("a.txt", "first"), file("b.txt", "second")]);
    const waiting = deriveView(store.getState(), 0);
    expect(waiting.attachments.files.map((f) => f.name)).toEqual(["a.txt", "b.txt"]);
    expect(waiting.button).toMatchObject({ label: "Checking leader…", enabled: false });
    expect(waiting.formStatus).not.toContain("doesn't take attachments yet");
    expect(statuses(store)).toEqual(["5 B · pending", "6 B · pending"]);
    await drain();
    expect(client.uploads).toEqual([]);
    client.emit({ scheduler: term });
    expect(deriveView(store.getState(), 0).button.enabled).toBe(true);
    await settled(() => client.uploads.length === 2, "both uploads once the leader verified");
    expect(client.uploads.map(decode)).toEqual(["first", "second"]);
    detach();
  });

  test("a share appends its text to the draft and its files meet the pick's limits, in one notice", () => {
    const store = new Store(capable(), { ...DEFAULT_FORM, prompt: "draft" });
    const big = new File([], "big.mov");
    Object.defineProperty(big, "size", { value: ATTACHMENT_LIMITS.fileBytes + 1 });
    store.receiveShare({
      files: [file("a.txt", "first"), big],
      refused: ["a task takes at most 10 files"],
      problems: ["Not received from the share: c.png."],
      text: "https://x.test",
    });
    const state = store.getState();
    expect(state.form.prompt).toBe("draft\n\nhttps://x.test");
    expect(state.attachments.map((f) => f.name)).toEqual(["a.txt"]);
    expect(state.attachNotice).toBe(
      "Not attached: a task takes at most 10 files; big.mov is 30 MB; a file can be at most 30 MB. Not received from the share: c.png.",
    );
  });

  test("a share with no leader taking attachments keeps its files listed, with the reason shown", () => {
    const client = capable();
    const store = new Store(client, { ...DEFAULT_FORM, prompt: "" });
    const detach = store.attach();
    client.emit({ machines: [autoMachine("dev-a"), autoMachine("dev-b")] });
    store.receiveShare({ files: [file("rec.mp4", "video")], refused: [], problems: [], text: "" });
    const view = deriveView(store.getState(), 0);
    expect(view.attachments.files.map((f) => f.name)).toEqual(["rec.mp4"]);
    expect(view.attachments.offered).toBe(false);
    expect(view.button).toMatchObject({ label: "Can't attach files", enabled: false });
    expect(store.getState().form.prompt).toBe("");
    detach();
  });

  /** A task held with files, as `#hold` leaves it, for a store built with it already held. */
  function heldWithFiles(id: string, files: readonly PickedFile[]): HeldTask {
    return { task: { ...QUEUED, id, state: "queued", createdAt: Date.now() }, files, failure: null, sending: false };
  }

  const pickedFile = (text: string | null): PickedFile => ({
    key: mintFileKey(),
    file: text === null ? null : new Blob([text]),
    name: "a.txt",
    type: "text/plain",
    size: 5,
    upload: { kind: "waiting" },
  });

  // The create still goes only to a verified leader taking files, once every file is stored: holding defers the check.
  test("with the socket down, the task is held with its files; they upload, then it is created, once a verified leader takes them", async () => {
    const client = capable();
    const store = new Store(client, { ...DEFAULT_FORM, prompt: "go" });
    const detach = store.attach();
    client.emit({ status: "retrying", registrySettled: false });
    store.addFiles([file("a.txt", "first"), file("b.txt", "second")]);
    const view = deriveView(store.getState(), 0);
    expect(view.button).toMatchObject({ label: "Queue when connected", enabled: true });
    expect(view.formStatus).toBe(
      "Not connected — a task you queue waits on this phone with its files, which upload when it is sent",
    );
    await store.spawn();
    const [entry] = store.getState().held;
    expect(entry?.task.spec.attachments).toBeUndefined();
    expect(entry?.files.map((f) => f.name)).toEqual(["a.txt", "b.txt"]);
    expect(store.getState().attachments).toEqual([]);
    await drain();
    expect(client.uploads).toEqual([]);

    client.emit({ status: "open", registrySettled: true });
    await settled(() => client.creates.length === 1, "the create");
    expect(client.uploads.map(decode)).toEqual(["first", "second"]);
    expect(firstCreate(client).spec.attachments?.map((ref) => ref.name)).toEqual(["a.txt", "b.txt"]);
    expect(firstCreate(client).id).toBe(entry?.task.id ?? "");
    expect(store.getState().held).toEqual([]);
    detach();
  });

  test("a held task with files fails, uploading nothing, on a leader that doesn't take them", async () => {
    const client = new ScriptedClient({ status: "retrying", registrySettled: false });
    const store = new Store(client, DEFAULT_FORM, [heldWithFiles("t-files", [pickedFile("first")])]);
    const detach = store.attach();
    client.emit({ status: "open", registrySettled: true });
    await settled(() => store.getState().held[0]?.failure !== null, "the failure");
    expect(store.getState().held[0]?.failure).toContain("doesn't take attachments");
    expect(client.uploads).toEqual([]);
    expect(client.creates).toEqual([]);
    detach();
  });

  test("held files with no bytes in memory are read back; one this phone didn't keep fails its task alone", async () => {
    const client = capable();
    client.emit({ status: "retrying", registrySettled: false });
    const lost = heldWithFiles("t-lost", [pickedFile(null)]);
    const keptFile = pickedFile(null);
    const kept = heldWithFiles("t-kept", [keptFile]);
    const readBytes = async (fileKey: string): Promise<Blob | null> =>
      fileKey === keptFile.key ? new Blob(["kept"]) : null;
    const store = new Store(client, DEFAULT_FORM, [lost, kept], undefined, readBytes);
    const detach = store.attach();
    client.emit({ status: "open", registrySettled: true });
    await settled(() => client.creates.length === 1, "the kept task's create");
    expect(store.getState().held.map(({ task, failure }) => [task.id, failure])).toEqual([
      ["t-lost", HELD_FILE_UNREAD],
    ]);
    expect(client.uploads.map(decode)).toEqual(["kept"]);
    expect(firstCreate(client).id).toBe("t-kept");
    detach();
  });

  test("a held upload with no answer leaves the task for the next socket, its stored files kept", async () => {
    const client = capable();
    client.emit({ status: "retrying", registrySettled: false });
    let answered = 0;
    client.onUpload = async () => (answered++ === 0 ? stored() : { ok: false, code: "unreachable" });
    const store = new Store(client, DEFAULT_FORM, [
      heldWithFiles("t-files", [pickedFile("first"), pickedFile("second")]),
    ]);
    const detach = store.attach();
    client.emit({ status: "open", registrySettled: true });
    await settled(() => client.uploads.length === 2, "both uploads");
    await settled(() => store.getState().held[0]?.sending === false, "the send given up");
    const [entry] = store.getState().held;
    expect(entry?.failure).toBeNull();
    expect(entry?.files.map((f) => f.upload.kind)).toEqual(["stored", "waiting"]);
    expect(client.creates).toEqual([]);

    client.onUpload = async () => stored();
    client.emit({ status: "retrying", registrySettled: false });
    client.emit({ status: "open", registrySettled: true });
    await settled(() => client.creates.length === 1, "the create");
    expect(client.uploads.map(decode)).toEqual(["first", "second", "second"]);
    expect(firstCreate(client).spec.attachments).toHaveLength(2);
    detach();
  });

  test("a held list another tab wrote keeps the bytes this tab holds for its files", async () => {
    const client = capable();
    client.emit({ status: "retrying", registrySettled: false });
    const ours = pickedFile("first");
    const store = new Store(client, DEFAULT_FORM, [heldWithFiles("t-files", [ours])], undefined, async () => null);
    const detach = store.attach();
    // Read from storage, so without bytes.
    store.adoptHeld([heldWithFiles("t-files", [{ ...ours, file: null }])]);
    expect(store.getState().held[0]?.files[0]?.file).toBe(ours.file);
    client.emit({ status: "open", registrySettled: true });
    await settled(() => client.creates.length === 1, "the create");
    expect(client.uploads.map(decode)).toEqual(["first"]);
    detach();
  });

  // Nothing about the leader is known while disconnected, so a pick waits rather than being refused.
  test("picked while offline, files stay pending with their local preview, and upload once the leader is back", async () => {
    const client = capable();
    const store = new Store(client, { ...DEFAULT_FORM, prompt: "go" });
    const detach = store.attach();
    client.emit({ status: "offline", settling: false, registrySettled: false });
    expect(deriveView(store.getState(), 0).attachments.offered).toBe(true);
    const shot = file("shot.png", "image", "image/png");
    store.addFiles([shot]);
    const view = deriveView(store.getState(), 0);
    expect(view.attachments.files[0]?.image).toBe(shot);
    expect(statuses(store)).toEqual(["5 B · pending"]);
    expect(view.meta).toBe("offline · waiting for network");
    await drain();
    expect(client.uploads).toEqual([]);
    client.emit({ status: "open", registrySettled: true });
    await settled(() => statuses(store)[0] === "PNG · 5 B", "stored once back");
    expect(client.uploads.map(decode)).toEqual(["image"]);
    detach();
  });

  test("an upload the network drops under shows pending, not failed, and goes again once the socket is back", async () => {
    const client = capable();
    let online = true;
    client.onUpload = async () => {
      if (online) return stored();
      // The socket notices first, as the browser's `offline` event makes it.
      client.emit({ status: "offline", settling: false, registrySettled: false });
      return { ok: false, code: "unreachable" };
    };
    const store = new Store(client, { ...DEFAULT_FORM, prompt: "go" });
    const detach = store.attach();
    online = false;
    store.addFiles([file("a.txt", "first")]);
    await settled(() => client.uploads.length === 1, "the upload");
    await drain();
    expect(statuses(store)).toEqual(["5 B · pending"]);
    online = true;
    client.emit({ status: "open", registrySettled: true });
    await settled(() => statuses(store)[0] === "TXT · 5 B", "stored once back");
    expect(client.uploads).toHaveLength(2);
    detach();
  });

  test("a file failed as unreachable while connected turns pending when the socket then drops", async () => {
    const client = capable();
    client.onUpload = async () => ({ ok: false, code: "unreachable" });
    const store = new Store(client, { ...DEFAULT_FORM, prompt: "go" });
    const detach = store.attach();
    store.addFiles([file("a.txt", "first")]);
    await settled(() => statuses(store)[0] === "Failed: unreachable", "the upload fails");
    client.emit({ status: "retrying", settling: false, registrySettled: false });
    expect(statuses(store)).toEqual(["5 B · pending"]);
    detach();
  });

  // No socket comes back under a rejected token, so "pending" would wait forever.
  test("under a rejected token, a file failed as unreachable stays failed", async () => {
    const client = capable();
    client.onUpload = async () => ({ ok: false, code: "unreachable" });
    const store = new Store(client, { ...DEFAULT_FORM, prompt: "go" });
    const detach = store.attach();
    store.addFiles([file("a.txt", "first")]);
    await settled(() => statuses(store)[0] === "Failed: unreachable", "the upload fails");
    client.emit({ status: "rejected", rejection: "unauthorized", settling: false, registrySettled: false });
    expect(statuses(store)).toEqual(["Failed: unreachable"]);
    detach();
  });
});

describe("a closed machine's drain reads", () => {
  const CLOSED = { at: 1, scan: 1, cpu: 0, mem: 0, free: 1, cl: 5 };
  const relayWith = (leaderCaps: readonly string[]): Partial<RelayState> => ({
    machines: [
      autoMachine("dev-a", { capabilities: leaderCaps }),
      autoMachine("dev-b", { capabilities: [CAPABILITIES.close], status: CLOSED }),
    ],
  });
  const asked = (client: ScriptedClient): number => client.sessionAsks.filter((id) => id === "dev-b").length;

  test("readDrain reads the queue and that machine's sessions, only under a drainPass leader", async () => {
    const passing = new ScriptedClient(relayWith([CAPABILITIES.drainPass]));
    const store = new Store(passing, { ...DEFAULT_FORM });
    const detach = store.attach();
    await drain();
    const sessions = asked(passing);
    const queues = passing.queueRequests.length;
    store.readDrain("dev-b");
    await drain();
    expect(asked(passing)).toBe(sessions + 1);
    expect(passing.queueRequests.length).toBeGreaterThan(queues);
    detach();

    const plain = new ScriptedClient(relayWith([CAPABILITIES.drain]));
    const other = new Store(plain, { ...DEFAULT_FORM });
    const detachOther = other.attach();
    await drain();
    const before = asked(plain);
    other.readDrain("dev-b");
    await drain();
    expect(asked(plain)).toBe(before);
    detachOther();
  });

  test("a queue-changed re-reads the closed machine's sessions, at most once per spacing, and only under drainPass", async () => {
    const client = new ScriptedClient(relayWith([CAPABILITIES.drainPass]));
    const store = new Store(client, { ...DEFAULT_FORM });
    const detach = store.attach();
    await drain();
    const base = asked(client);
    const realNow = Date.now;
    const timers = captureTimers();
    let now = 1_000_000;
    Date.now = () => now;
    try {
      client.nudge({ at: 2, tasks: ["x"] });
      await drain();
      expect(asked(client)).toBe(base + 1);
      // Dropped inside the spacing, but read once it ends: the last nudge of a burst is never lost.
      now += 4_000;
      client.nudge({ at: 3, tasks: ["x"] });
      client.nudge({ at: 4, tasks: ["x"] });
      await drain();
      expect(asked(client)).toBe(base + 1);
      expect(timers.armed(6_000)).toBe(1);
      now += 6_000;
      timers.fire(6_000);
      await drain();
      expect(asked(client)).toBe(base + 2);
      now += 11_000;
      client.nudge({ at: 5, tasks: ["x"] });
      await drain();
      expect(asked(client)).toBe(base + 3);
    } finally {
      Date.now = realNow;
      timers.restore();
    }
    detach();

    const plain = new ScriptedClient(relayWith([CAPABILITIES.drain]));
    const other = new Store(plain, { ...DEFAULT_FORM });
    const detachOther = other.attach();
    await drain();
    const before = asked(plain);
    plain.nudge({ at: 2, tasks: ["x"] });
    await drain();
    expect(asked(plain)).toBe(before);
    detachOther();
  });
});

describe("the Work screen's session reads", () => {
  let fake: ReturnType<typeof fakeHistory>;
  let restoreClock: () => void = () => {};

  afterEach(() => {
    fake.restore();
    restoreClock();
  });

  /** A machine sending `sg`; the same `lastSeen` throughout, so no push reads as a wake. */
  const live = (deviceId: string, sg: number, fields: Partial<Machine> = {}): Machine =>
    autoMachine(deviceId, {
      capabilities: [CAPABILITIES.sessionLive],
      status: { at: 1, scan: 1, cpu: 0, mem: 0, free: 1, sess: [1], sg },
      ...fields,
    });
  const asked = (client: ScriptedClient, deviceId: string): number =>
    client.sessionAsks.filter((id) => id === deviceId).length;
  /** Date.now and the timers, both the test's: the spacing is never raced against a real clock. */
  const fakeClock = (): { advance: (ms: number) => void; timers: ReturnType<typeof captureTimers> } => {
    const realNow = Date.now;
    const timers = captureTimers();
    let now = 1_000_000;
    Date.now = () => now;
    restoreClock = () => {
      Date.now = realNow;
      timers.restore();
      restoreClock = () => {};
    };
    return { advance: (ms) => (now += ms), timers };
  };

  test("reads every connected machine as it opens, never an asleep one, and no sg change while it is closed", async () => {
    fake = fakeHistory();
    const asleep = autoMachine("dev-c", { connected: false });
    const client = new ScriptedClient({ machines: [autoMachine("dev-a"), live("dev-b", 7), asleep] });
    const store = new Store(client, { ...DEFAULT_FORM });
    const detach = store.attach();
    await drain();
    const before = { a: asked(client, "dev-a"), b: asked(client, "dev-b") };
    client.emit({ machines: [autoMachine("dev-a"), live("dev-b", 8), asleep] });
    await drain();
    expect(asked(client, "dev-b")).toBe(before.b);

    store.openWork();
    await drain();
    expect(asked(client, "dev-a")).toBe(before.a + 1);
    expect(asked(client, "dev-b")).toBe(before.b + 1);
    expect(asked(client, "dev-c")).toBe(0);
    detach();
  });

  test("re-reads a machine on each sg change while open, at most once per spacing, with a trailing read", async () => {
    fake = fakeHistory();
    const client = new ScriptedClient({ machines: [autoMachine("dev-a"), live("dev-b", 7)] });
    const store = new Store(client, { ...DEFAULT_FORM });
    const detach = store.attach();
    await drain();
    const { advance, timers } = fakeClock();
    store.openWork();
    await drain();
    const base = asked(client, "dev-b");

    // Inside the spacing the open's read began: held, then read once it ends, however many came meanwhile.
    advance(4_000);
    client.emit({ machines: [autoMachine("dev-a"), live("dev-b", 8)] });
    client.emit({ machines: [autoMachine("dev-a"), live("dev-b", 9)] });
    await drain();
    expect(asked(client, "dev-b")).toBe(base);
    expect(timers.armed(6_000)).toBe(1);
    advance(6_000);
    timers.fire(6_000);
    await drain();
    expect(asked(client, "dev-b")).toBe(base + 1);

    // Past the spacing: read at once. A status whose sg did not move reads nothing.
    advance(11_000);
    client.emit({ machines: [autoMachine("dev-a"), live("dev-b", 10)] });
    await drain();
    expect(asked(client, "dev-b")).toBe(base + 2);
    client.emit({
      machines: [
        autoMachine("dev-a"),
        live("dev-b", 10, { status: { at: 9, scan: 1, cpu: 0, mem: 0, free: 1, sess: [2], sg: 10 } }),
      ],
    });
    advance(11_000);
    await drain();
    expect(asked(client, "dev-b")).toBe(base + 2);
    detach();
  });

  test("falls back to the session counts for a machine without sessionLive, or a status without sg", async () => {
    fake = fakeHistory();
    const status = (sess: number, sg?: number) => ({
      at: 1,
      scan: 1,
      cpu: 0,
      mem: 0,
      free: 1,
      sess: [sess],
      ...(sg === undefined ? {} : { sg }),
    });
    // dev-b sends an sg it does not advertise: never read on it. dev-c advertises it but its tick carried none.
    const machines = (sess: number, sg: number): Machine[] => [
      autoMachine("dev-b", { status: status(sess, sg) }),
      autoMachine("dev-c", { capabilities: [CAPABILITIES.sessionLive], status: status(sess) }),
    ];
    const client = new ScriptedClient({ machines: machines(1, 1) });
    const store = new Store(client, { ...DEFAULT_FORM });
    const detach = store.attach();
    await drain();
    const { advance } = fakeClock();
    store.openWork();
    await drain();
    const base = { b: asked(client, "dev-b"), c: asked(client, "dev-c") };

    advance(11_000);
    client.emit({ machines: machines(1, 2) });
    await drain();
    expect(asked(client, "dev-b")).toBe(base.b);
    client.emit({ machines: machines(2, 2) });
    await drain();
    expect(asked(client, "dev-b")).toBe(base.b + 1);
    expect(asked(client, "dev-c")).toBe(base.c + 1);
    detach();
  });

  test("a trailing read skips a machine that fell asleep meanwhile: it keeps its last read", async () => {
    fake = fakeHistory();
    const client = new ScriptedClient({ machines: [live("dev-b", 7)] });
    const store = new Store(client, { ...DEFAULT_FORM });
    const detach = store.attach();
    await drain();
    const { advance, timers } = fakeClock();
    store.openWork();
    await drain();
    const base = asked(client, "dev-b");
    advance(4_000);
    client.emit({ machines: [live("dev-b", 8)] });
    client.emit({ machines: [live("dev-b", 8, { connected: false })] });
    advance(6_000);
    timers.fire(6_000);
    await drain();
    expect(asked(client, "dev-b")).toBe(base);
    detach();
  });

  test("closing a session on a machine that is not connected sends nothing and says so", async () => {
    fake = fakeHistory();
    const client = new ScriptedClient({ machines: [autoMachine("dev-c", { connected: false })] });
    const store = new Store(client, { ...DEFAULT_FORM });
    const detach = store.attach();
    await drain();
    await store.closeSession("dev-c", "%1");
    expect(store.getState().workNotice).toBe("That session's machine isn't connected");
    expect(asked(client, "dev-c")).toBe(0);
    detach();
  });

  test("a machine's failed close and custodian notes clear when it reconnects, and only its own", async () => {
    fake = fakeHistory();
    const client = new ScriptedClient({
      machines: [autoMachine("dev-a"), autoMachine("dev-c", { connected: false })],
    });
    const store = new Store(client, { ...DEFAULT_FORM });
    const detach = store.attach();
    await drain();
    for (const deviceId of ["dev-a", "dev-c"]) {
      await store.setMachineOpen(deviceId, false);
      await store.custodianControl(deviceId, { act: "round" });
    }
    expect(store.getState().availability["dev-c"]?.kind).toBe("failed");
    expect(store.getState().custodian["dev-c"]?.kind).toBe("failed");

    // Still offline: an unrelated registry push leaves the notes.
    client.emit({ machines: [autoMachine("dev-a", { lastSeen: 2 }), autoMachine("dev-c", { connected: false })] });
    expect(store.getState().availability["dev-c"]?.kind).toBe("failed");

    client.emit({ machines: [autoMachine("dev-a", { lastSeen: 2 }), autoMachine("dev-c", { lastSeen: 3 })] });
    expect(store.getState().availability["dev-c"]).toBeUndefined();
    expect(store.getState().custodian["dev-c"]).toBeUndefined();
    // dev-a never left: its notes are about an attempt the reconnect says nothing of.
    expect(store.getState().availability["dev-a"]?.kind).toBe("failed");
    expect(store.getState().custodian["dev-a"]?.kind).toBe("failed");
    detach();
  });

  test("a trailing read is dropped when the screen closed meanwhile", async () => {
    fake = fakeHistory();
    const client = new ScriptedClient({ machines: [live("dev-b", 7)] });
    const store = new Store(client, { ...DEFAULT_FORM });
    const detach = store.attach();
    await drain();
    const { advance, timers } = fakeClock();
    store.setWide(true);
    await drain();
    const base = asked(client, "dev-b");
    advance(4_000);
    client.emit({ machines: [live("dev-b", 8)] });
    store.setWide(false);
    advance(6_000);
    timers.fire(6_000);
    await drain();
    expect(asked(client, "dev-b")).toBe(base);
    detach();
  });

  test("a hidden document reads nothing on an sg change, and reads once it shows again", async () => {
    fake = fakeHistory();
    const client = new ScriptedClient({ machines: [live("dev-b", 7)] });
    const store = new Store(client, { ...DEFAULT_FORM });
    const detach = store.attach();
    await drain();
    const { advance } = fakeClock();
    store.setWide(true);
    await drain();
    const base = asked(client, "dev-b");
    try {
      setVisibility("hidden");
      advance(11_000);
      client.emit({ machines: [live("dev-b", 8)] });
      await drain();
      expect(asked(client, "dev-b")).toBe(base);
      setVisibility("visible");
      await drain();
      expect(asked(client, "dev-b")).toBe(base + 1);
    } finally {
      setVisibility("visible");
      detach();
    }
  });

  test("a status tick without sg keeps the key: it reads nothing, and nothing again when sg returns unmoved", async () => {
    fake = fakeHistory();
    const noSg = (): Machine => live("dev-b", 7, { status: { at: 1, scan: 1, cpu: 0, mem: 0, free: 1, sess: [1] } });
    const client = new ScriptedClient({ machines: [live("dev-b", 7)] });
    const store = new Store(client, { ...DEFAULT_FORM });
    const detach = store.attach();
    await drain();
    const { advance } = fakeClock();
    store.openWork();
    await drain();
    const base = asked(client, "dev-b");
    advance(11_000);
    client.emit({ machines: [noSg()] });
    await drain();
    client.emit({ machines: [live("dev-b", 7)] });
    await drain();
    expect(asked(client, "dev-b")).toBe(base);
    detach();
  });

  test("closing the screen under a drain leader reads a closed machine's sessions no more for the key's change", async () => {
    fake = fakeHistory();
    const closed = (sg: number): Machine =>
      autoMachine("dev-b", {
        capabilities: [CAPABILITIES.close, CAPABILITIES.sessionLive],
        status: { at: 1, scan: 1, cpu: 0, mem: 0, free: 1, sess: [1], sg, cl: 5 },
      });
    const client = new ScriptedClient({
      machines: [autoMachine("dev-a", { capabilities: [CAPABILITIES.drainPass] }), closed(1)],
    });
    const store = new Store(client, { ...DEFAULT_FORM });
    const detach = store.attach();
    await drain();
    const { advance } = fakeClock();
    store.setWide(true);
    await drain();
    store.setWide(false);
    await drain();
    const base = asked(client, "dev-b");
    advance(11_000);
    client.emit({ machines: [autoMachine("dev-a", { capabilities: [CAPABILITIES.drainPass] }), closed(1)] });
    await drain();
    expect(asked(client, "dev-b")).toBe(base);
    detach();
  });
});

describe("the archivist's counts", () => {
  let fake: ReturnType<typeof fakeHistory>;

  afterEach(() => fake.restore());

  test("are not asked for while the Fleet screen is closed, and once it opens", async () => {
    fake = fakeHistory();
    const client = new ScriptedClient({ archivist: archivistEntry("arch-1") });
    const store = new Store(client);
    const detach = store.attach();
    try {
      // A negative assertion: a non-event cannot be polled.
      await Bun.sleep(20);
      expect(client.archiveAsks).toBe(0);
      store.openFleet();
      await pollUntil(() => store.getState().archiveStatus !== null, "the counts to land");
      expect(client.archiveAsks).toBe(1);
      expect(store.getState().archiveStatus).toEqual({ deviceId: "arch-1", reply: ARCHIVE_STATUS });
      // Another relay push inside the minute reads nothing more.
      client.emit({ registrySize: 9 });
      expect(client.archiveAsks).toBe(1);
    } finally {
      detach();
    }
  });

  test("are not asked for while the tab is hidden or the socket is down, and are once it is back", async () => {
    fake = fakeHistory();
    const client = new ScriptedClient({ archivist: archivistEntry("arch-1") });
    const store = new Store(client);
    const detach = store.attach();
    try {
      setVisibility("hidden");
      store.openFleet();
      // Negative assertions: a non-event cannot be polled.
      await Bun.sleep(20);
      expect(client.archiveAsks).toBe(0);
      setVisibility("visible");
      client.emit({ status: "retrying" });
      await Bun.sleep(20);
      expect(client.archiveAsks).toBe(0);
      client.emit({ status: "open" });
      await pollUntil(() => store.getState().archiveStatus !== null, "the counts after the socket is back");
      expect(client.archiveAsks).toBe(1);
    } finally {
      setVisibility("visible");
      detach();
    }
  });

  test("a failed ask leaves no counts and throws nothing", async () => {
    fake = fakeHistory();
    const client = new ScriptedClient({ archivist: archivistEntry("arch-1") });
    client.onArchiveStatus = (): Promise<ArchiveStatusReply | null> =>
      Promise.reject(new RequestFailure("timeout", "no answer"));
    const store = new Store(client);
    const detach = store.attach();
    try {
      store.openFleet();
      await pollUntil(() => client.archiveAsks === 1, "the ask");
      await Bun.sleep(10);
      expect(store.getState().archiveStatus).toBeNull();
    } finally {
      detach();
    }
  });

  test("an error reply, like no reply, leaves no counts", async () => {
    fake = fakeHistory();
    const client = new ScriptedClient({ archivist: archivistEntry("arch-1") });
    client.onArchiveStatus = async (): Promise<ArchiveStatusReply | null> => ({
      ok: false,
      code: "internal_error",
      message: "archive status failed",
    });
    const store = new Store(client);
    const detach = store.attach();
    try {
      store.openFleet();
      await pollUntil(() => client.archiveAsks === 1, "the ask");
      await Bun.sleep(10);
      expect(store.getState().archiveStatus).toBeNull();
    } finally {
      detach();
    }
  });

  test("are dropped when the seat moves to another device, and read again from the new one", async () => {
    fake = fakeHistory();
    const client = new ScriptedClient({ archivist: archivistEntry("arch-1") });
    const store = new Store(client);
    const detach = store.attach();
    try {
      store.openFleet();
      await pollUntil(() => store.getState().archiveStatus?.deviceId === "arch-1", "the first counts");
      client.emit({ archivist: archivistEntry("arch-2") });
      await pollUntil(() => store.getState().archiveStatus?.deviceId === "arch-2", "the counts of the new seat");
      expect(client.archiveAsks).toBe(2);
    } finally {
      detach();
    }
  });

  test("are dropped when the archivist goes offline", async () => {
    fake = fakeHistory();
    const client = new ScriptedClient({ archivist: archivistEntry("arch-1") });
    const store = new Store(client);
    const detach = store.attach();
    try {
      store.openFleet();
      await pollUntil(() => store.getState().archiveStatus !== null, "the counts");
      client.emit({ archivist: archivistEntry("arch-1", false) });
      expect(store.getState().archiveStatus).toBeNull();
      expect(client.archiveAsks).toBe(1);
    } finally {
      detach();
    }
  });
});

// DESIGN.md, Archivist, A32, A35, A36d–A36f: which side answers a chart, read from the registry at ask time.
describe("history sources", () => {
  let fake: ReturnType<typeof fakeHistory>;

  afterEach(() => fake.restore());

  const ONLINE = { archivist: archivistEntry("arch-1") };
  const ACCOUNT_ID = "org-1:acct-1";
  const points = (request: { from: number; to: number; step: number }): number =>
    (request.to - request.from) / request.step + 1;

  test("a connected machine's short ranges come from its daemon, 90 days and a year from the archive", async () => {
    fake = fakeHistory();
    const client = new ScriptedClient(ONLINE);
    const store = new Store(client);

    await store.showHistory({ kind: "machine", deviceId: "dev-a" }, "24h");
    expect(client.metricsAsks.map((ask) => [ask.deviceId, ask.request.step])).toEqual([["dev-a", 300]]);
    expect(client.archiveMetricsAsks).toEqual([]);

    await store.showHistory({ kind: "machine", deviceId: "dev-a" }, "90d");
    await store.showHistory({ kind: "machine", deviceId: "dev-a" }, "1y");
    expect(client.metricsAsks).toHaveLength(1);
    expect(client.archiveMetricsAsks.map((ask) => ["machine" in ask ? ask.machine : null, ask.step])).toEqual([
      ["dev-a", 21_600],
      ["dev-a", 86_400],
    ]);
    // Both fit one reply's point cap, which the archivist refuses past.
    for (const ask of client.archiveMetricsAsks) expect(points(ask)).toBeLessThanOrEqual(METRICS_MAX_POINTS);
    expect(store.getState().history).toMatchObject({ range: "1y", step: 86_400, result: { kind: "ok" } });
  });

  test("an asleep machine's chart comes from the archive at every range", async () => {
    fake = fakeHistory();
    const client = new ScriptedClient({
      ...ONLINE,
      machines: [autoMachine("dev-a"), autoMachine("dev-z", { connected: false })],
    });
    const store = new Store(client);

    await store.showHistory({ kind: "machine", deviceId: "dev-z" }, "6h");
    expect(client.metricsAsks).toEqual([]);
    expect(client.archiveMetricsAsks).toEqual([
      expect.objectContaining({ machine: "dev-z", step: 30, names: ["cpu_pct", "mem_pct", "disk_pct"] }),
    ]);
  });

  test("an account's chart comes merged from the archive, asked and narrowed by its store key", async () => {
    fake = fakeHistory();
    const client = new ScriptedClient(ONLINE, accountKey);
    const storeKey = await client.accountStoreKey(ACCOUNT_ID);
    // The archive's merge drops `machine` and `exclave` and keeps `account`, as the store key.
    client.onArchiveMetrics = async (request): Promise<MetricsReply> => {
      const series: MetricsSeries[] = [
        { metric: "quota_5h_pct", labels: { account: storeKey }, points: [[request.to, 40]] },
        { metric: "quota_7d_pct", labels: { account: storeKey, model: "opus" }, points: [[request.to, 70]] },
      ];
      return { series };
    };
    const store = new Store(client);

    await store.showHistory({ kind: "account", accountId: ACCOUNT_ID, deviceId: "dev-a" }, "24h");
    expect(client.metricsAsks).toEqual([]);
    expect(client.archiveMetricsAsks).toHaveLength(1);
    const [ask] = client.archiveMetricsAsks;
    expect(ask !== undefined && "account" in ask ? [ask.account, ask.labels] : ask).toEqual([storeKey, undefined]);
    const result = store.getState().history?.result;
    expect(result?.kind === "ok" ? result.series.map((s) => [s.metric, s.labels, s.points[0]?.[1]]) : result).toEqual([
      ["quota_5h_pct", {}, 40],
      ["quota_7d_pct", { model: "opus" }, 70],
    ]);
  });

  test("an install without the account key keeps an account's chart on its host", async () => {
    fake = fakeHistory();
    const client = new ScriptedClient(ONLINE);
    const store = new Store(client);

    await store.showHistory({ kind: "account", accountId: ACCOUNT_ID, deviceId: "dev-a" }, "1y");
    expect(client.archiveMetricsAsks).toEqual([]);
    expect(client.metricsAsks).toEqual([
      { deviceId: "dev-a", request: expect.objectContaining({ step: 300, labels: { account: ACCOUNT_ID } }) },
    ]);
    expect(store.getState().history?.range).toBe("24h");
  });

  test("with no archivist, charts read as before it: an account from its host, and no long range", async () => {
    fake = fakeHistory();
    const client = new ScriptedClient({}, accountKey);
    const store = new Store(client);

    await store.showHistory({ kind: "account", accountId: ACCOUNT_ID, deviceId: "dev-b" }, "30d");
    // A long range remembered from when it was online opens at a day.
    await store.showHistory({ kind: "machine", deviceId: "dev-a" }, "1y");
    expect(client.archiveMetricsAsks).toEqual([]);
    expect(client.metricsAsks.map((ask) => [ask.deviceId, ask.request.step])).toEqual([
      ["dev-b", 3600],
      ["dev-a", 300],
    ]);
    expect(store.getState().history?.range).toBe("24h");
  });

  test("a long range falls back to a day from the daemon when the archivist leaves", async () => {
    fake = fakeHistory();
    const client = new ScriptedClient(ONLINE);
    const store = new Store(client);
    const detach = store.attach();
    try {
      await store.showHistory({ kind: "machine", deviceId: "dev-a" }, "90d");
      expect(client.archiveMetricsAsks).toHaveLength(1);

      client.emit({ archivist: archivistEntry("arch-1", false) });
      expect(store.getState().history?.range).toBe("24h");
      await pollUntil(() => store.getState().history?.result.kind === "ok", "the day's chart");
      expect(client.metricsAsks.map((ask) => [ask.deviceId, ask.request.step])).toEqual([["dev-a", 300]]);

      // A short range open as it leaves stays as it is.
      client.emit({ archivist: archivistEntry("arch-1") });
      await store.showHistory({ kind: "machine", deviceId: "dev-a" }, "30d");
      client.emit({ archivist: archivistEntry("arch-1", false) });
      expect(store.getState().history?.range).toBe("30d");
      expect(client.metricsAsks).toHaveLength(2);
    } finally {
      detach();
    }
  });

  test("with no archivist, an asleep machine's chart still goes to its daemon", async () => {
    fake = fakeHistory();
    const client = new ScriptedClient({ machines: [autoMachine("dev-z", { connected: false })] });
    const store = new Store(client);

    await store.showHistory({ kind: "machine", deviceId: "dev-z" }, "24h");
    expect(client.archiveMetricsAsks).toEqual([]);
    expect(client.metricsAsks.map((ask) => ask.deviceId)).toEqual(["dev-z"]);
  });

  test("an asleep machine's chart closes when the archivist leaves, asking nothing", async () => {
    fake = fakeHistory();
    const client = new ScriptedClient({
      ...ONLINE,
      machines: [autoMachine("dev-a"), autoMachine("dev-z", { connected: false })],
    });
    const store = new Store(client);
    const detach = store.attach();
    try {
      await store.showHistory({ kind: "machine", deviceId: "dev-z" }, "1y");
      expect(store.getState().history).toMatchObject({ range: "1y", result: { kind: "ok" } });

      client.emit({ archivist: archivistEntry("arch-1", false) });
      expect(store.getState().history).toBeNull();
      expect(client.metricsAsks).toEqual([]);
    } finally {
      detach();
    }
  });

  test("an account's long chart falls back to its host, or says the archivist is away with none", async () => {
    fake = fakeHistory();
    const client = new ScriptedClient(ONLINE, accountKey);
    const store = new Store(client);
    const detach = store.attach();
    try {
      await store.showHistory({ kind: "account", accountId: ACCOUNT_ID, deviceId: "dev-a" }, "1y");
      client.emit({ archivist: archivistEntry("arch-1", false) });
      expect(store.getState().history?.range).toBe("24h");
      await pollUntil(() => store.getState().history?.result.kind === "ok", "the day's chart");
      expect(client.metricsAsks.map((ask) => [ask.deviceId, ask.request.step])).toEqual([["dev-a", 300]]);

      // Every host asleep: the chart came from the archive alone.
      client.emit({ archivist: archivistEntry("arch-1") });
      await store.showHistory({ kind: "account", accountId: ACCOUNT_ID, deviceId: null }, "1y");
      expect(client.archiveMetricsAsks).toHaveLength(2);
      client.emit({ archivist: archivistEntry("arch-1", false) });
      await pollUntil(() => store.getState().history?.result.kind === "failed", "the failure");
      expect(store.getState().history).toMatchObject({
        range: "24h",
        result: { kind: "failed", message: "No answer — the archivist may be offline." },
      });
      expect(client.metricsAsks).toHaveLength(1);
    } finally {
      detach();
    }
  });

  test("a chart the archive can't serve doesn't cost the next one its remembered long range", async () => {
    fake = fakeHistory();
    const client = new ScriptedClient(ONLINE);
    const store = new Store(client);

    await store.showHistory({ kind: "machine", deviceId: "dev-a" }, "1y");
    // No account key: the account's chart clamps to a day.
    await store.showHistory({ kind: "account", accountId: ACCOUNT_ID, deviceId: "dev-a" });
    expect(store.getState().history?.range).toBe("24h");
    await store.showHistory({ kind: "machine", deviceId: "dev-a" });
    expect(store.getState().history?.range).toBe("1y");
  });

  test("the archive's failures say the archivist, not the machine", async () => {
    fake = fakeHistory();
    const client = new ScriptedClient({ ...ONLINE, machines: [autoMachine("dev-a", { connected: false })] });
    const store = new Store(client);
    const failure = async (): Promise<unknown> => {
      await store.showHistory({ kind: "machine", deviceId: "dev-a" }, "24h");
      return store.getState().history?.result;
    };

    client.onArchiveMetrics = () => Promise.reject(new RequestFailure("timeout", "no reply"));
    expect(await failure()).toEqual({ kind: "failed", message: "No answer — the archivist may be offline." });
    client.onArchiveMetrics = () => Promise.reject(new RequestFailure("offline", "the archivist is offline"));
    expect(await failure()).toEqual({ kind: "failed", message: "No answer — the archivist may be offline." });
    client.onArchiveMetrics = () => Promise.reject(new RequestFailure("unknown", "never seen"));
    expect(await failure()).toEqual({
      kind: "failed",
      message: "The relay couldn't deliver the request to the archivist.",
    });
    client.onArchiveMetrics = async () => null;
    expect(await failure()).toEqual({
      kind: "failed",
      message: "Couldn't read the archivist's answer. Update the archivist and the app to matching versions.",
    });
    client.onArchiveMetrics = async () => ({ ok: false, code: "internal_error", message: "boom" });
    expect(await failure()).toEqual({ kind: "failed", message: "The archivist couldn't read its history store." });
  });
});

// DESIGN.md, Archivist, A34, A35, A36g–A36j: the Work screen's Older section, read page by page from the archive.
describe("task history", () => {
  let fake: ReturnType<typeof fakeHistory>;

  afterEach(() => fake.restore());

  const ONLINE = { archivist: archivistEntry("arch-1") };

  function archivedRow(id: string, endedAt = 1_000): ArchivedTask {
    return {
      task: { id, spec: { repo: ORIGIN, mode: "worktree", title: id }, state: "done", createdAt: endedAt - 1 },
      endedAt,
      machine: "dev-a",
      account: null,
      alias: null,
    };
  }

  function rows(prefix: string, count: number): ArchivedTask[] {
    return Array.from({ length: count }, (_, i) => archivedRow(`${prefix}-${i}`, 10_000 - i));
  }

  test("with no archivist, nothing is asked and Older never opens", async () => {
    fake = fakeHistory();
    const client = new ScriptedClient();
    const store = new Store(client);
    const detach = store.attach();
    try {
      store.openWork();
      store.toggleOlder();
      // A negative assertion: a non-event cannot be polled.
      await Bun.sleep(20);
      expect(client.archiveTaskAsks).toEqual([]);
      expect(store.getState().older.list).toBeNull();
    } finally {
      detach();
    }
  });

  test("reads nothing until Older opens, then page one, and Load older from its cursor", async () => {
    fake = fakeHistory();
    const client = new ScriptedClient(ONLINE);
    const first = rows("a", 20);
    const cursor = { endedAt: 9_981, createdAt: 9_980, id: "a-19" };
    const machines = [{ deviceId: "dev-gone", name: "old-box", lastSeen: 9_000 }];
    client.onArchiveTasks = async (request) =>
      request.before === undefined
        ? { ok: true, tasks: first, total: 25, next: cursor, machines }
        : { ok: true, tasks: rows("b", 5), total: 25, next: null };
    const store = new Store(client);
    const detach = store.attach();
    try {
      store.openWork();
      // A negative assertion: a non-event cannot be polled.
      await Bun.sleep(20);
      expect(client.archiveTaskAsks).toEqual([]);

      store.toggleOlder();
      await pollUntil(() => store.getState().older.list?.kind === "ok", "page one");
      expect(client.archiveTaskAsks).toEqual([{ limit: 20 }]);

      store.loadOlder();
      await pollUntil(() => {
        const list = store.getState().older.list;
        return list?.kind === "ok" && list.next === null;
      }, "the next page");
      expect(client.archiveTaskAsks[1]).toEqual({ limit: 20, before: cursor });
      const list = store.getState().older.list;
      expect(list?.kind === "ok" ? list.tasks.length : list).toBe(25);
      // Page one's machine listing outlives the pages after it, which carry none.
      expect(list?.kind === "ok" ? list.machines : list).toEqual(machines);
    } finally {
      detach();
    }
  });

  test("a filter pick reads again with it and closes its sheet through history", async () => {
    fake = fakeHistory();
    const client = new ScriptedClient(ONLINE);
    const store = new Store(client);
    const detach = store.attach();
    try {
      store.openWork();
      store.toggleOlder();
      await pollUntil(() => client.archiveTaskAsks.length === 1, "page one");
      store.openOlderSheet("outcome");
      expect(store.getState().older.sheet).toBe("outcome");
      store.pickOlder({ outcome: "failed" });
      fake.settle(store);
      expect(store.getState().older.sheet).toBeNull();
      expect(store.getState().work).toBe(true);
      await pollUntil(() => client.archiveTaskAsks.length === 2, "the filtered read");
      expect(client.archiveTaskAsks[1]).toEqual({ limit: 20, outcome: "failed" });

      store.clearOlderFilters();
      await pollUntil(() => client.archiveTaskAsks.length === 3, "the cleared read");
      expect(client.archiveTaskAsks[2]).toEqual({ limit: 20 });
    } finally {
      detach();
    }
  });

  test("a re-read keeps the last machine listing until its own page one replaces it", async () => {
    fake = fakeHistory();
    const client = new ScriptedClient(ONLINE);
    const before = [{ deviceId: "dev-gone", name: "old-box", lastSeen: 9_000 }];
    const after = [{ deviceId: "dev-far", name: "far-box", lastSeen: 100 }];
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    client.onArchiveTasks = async (request) => {
      if (request.outcome === undefined)
        return { ok: true, tasks: rows("a", 1), total: 1, next: null, machines: before };
      await gate;
      return { ok: true, tasks: rows("a", 1), total: 1, next: null, machines: after };
    };
    const store = new Store(client);
    const detach = store.attach();
    const machinesOf = (): unknown => {
      const list = store.getState().older.list;
      return list === null || list.kind === "failed" ? list : list.machines;
    };
    try {
      store.openWork();
      store.toggleOlder();
      await pollUntil(() => store.getState().older.list?.kind === "ok", "page one");
      store.pickOlder({ outcome: "failed" });
      await pollUntil(() => store.getState().older.list?.kind === "loading", "the re-read");
      expect(machinesOf()).toEqual(before);
      release();
      await pollUntil(() => store.getState().older.list?.kind === "ok", "the filtered page");
      expect(machinesOf()).toEqual(after);
    } finally {
      detach();
    }
  });

  test("the search asks once typing pauses, trimmed", async () => {
    fake = fakeHistory();
    const client = new ScriptedClient(ONLINE);
    const store = new Store(client);
    const detach = store.attach();
    try {
      store.openWork();
      store.toggleOlder();
      await pollUntil(() => client.archiveTaskAsks.length === 1, "page one");
      store.searchOlder("de");
      store.searchOlder("deploy ");
      expect(store.getState().older.filters.title).toBe("deploy ");
      expect(client.archiveTaskAsks).toHaveLength(1);
      await pollUntil(() => client.archiveTaskAsks.length === 2, "the search");
      expect(client.archiveTaskAsks[1]).toEqual({ limit: 20, title: "deploy" });
      // A negative assertion: the first keystroke's timer was replaced, so no second read follows.
      await Bun.sleep(OLDER_SEARCH_MS + 50);
      expect(client.archiveTaskAsks).toHaveLength(2);
    } finally {
      detach();
    }
  });

  test("a page holding only tasks the live queue lists reads on to the next", async () => {
    fake = fakeHistory();
    const client = new ScriptedClient(ONLINE);
    client.onQueue = async () => ({
      tasks: [
        { ...QUEUED, id: "a-0", state: "done" },
        { ...QUEUED, id: "a-1", state: "done" },
      ],
      at: 1,
    });
    const cursor = { endedAt: 1, createdAt: 0, id: "a-1" };
    client.onArchiveTasks = async (request) =>
      request.before === undefined
        ? { ok: true, tasks: rows("a", 2), total: 3, next: cursor }
        : { ok: true, tasks: [archivedRow("old")], total: 3, next: null };
    const store = new Store(client);
    const detach = store.attach();
    try {
      store.openWork();
      await pollUntil(() => store.getState().queueView?.kind === "ok", "the live queue");
      store.toggleOlder();
      await pollUntil(() => {
        const list = store.getState().older.list;
        return list?.kind === "ok" && list.next === null;
      }, "the read-on");
      expect(client.archiveTaskAsks).toEqual([{ limit: 20 }, { limit: 20, before: cursor }]);
    } finally {
      detach();
    }
  });

  test("an unanswered read says the archivist may be offline; a later page's failure keeps the rows", async () => {
    fake = fakeHistory();
    const client = new ScriptedClient(ONLINE);
    client.onArchiveTasks = () => Promise.reject(new RequestFailure("timeout", "no answer"));
    const store = new Store(client);
    const detach = store.attach();
    try {
      store.openWork();
      store.toggleOlder();
      await pollUntil(() => store.getState().older.list?.kind === "failed", "the failure");
      expect(store.getState().older.list).toEqual({
        kind: "failed",
        message: "No answer — the archivist may be offline.",
      });

      client.onArchiveTasks = async () => ({
        ok: true,
        tasks: rows("a", 1),
        total: 2,
        next: { endedAt: 1, createdAt: 0, id: "a-0" },
      });
      store.toggleOlder();
      store.toggleOlder();
      await pollUntil(() => store.getState().older.list?.kind === "ok", "page one");
      // An archivist too old to list its machines: the Machine sheet falls back to the rows read.
      const first = store.getState().older.list;
      expect(first?.kind === "ok" ? first.machines : first).toBeNull();
      client.onArchiveTasks = async () => ({ ok: false, code: "internal_error", message: "boom" });
      store.loadOlder();
      await pollUntil(() => {
        const list = store.getState().older.list;
        return list?.kind === "ok" && list.moreError !== null;
      }, "the later failure");
      const list = store.getState().older.list;
      expect(list?.kind === "ok" ? [list.tasks.length, list.moreError] : list).toEqual([
        1,
        "The archivist couldn't read its task history.",
      ]);
    } finally {
      detach();
    }
  });

  test("goes on the registry push that drops the archivist, its sheet closing, and reads nothing more", async () => {
    fake = fakeHistory();
    const client = new ScriptedClient(ONLINE);
    const store = new Store(client);
    const detach = store.attach();
    try {
      store.openWork();
      store.toggleOlder();
      await pollUntil(() => store.getState().older.list?.kind === "ok", "page one");
      store.openOlderSheet("dates");

      client.emit({ archivist: archivistEntry("arch-1", false) });
      fake.settle(store);
      expect(store.getState().older).toMatchObject({ open: false, list: null, sheet: null });
      expect(store.getState().work).toBe(true);

      client.emit({ archivist: archivistEntry("arch-1") });
      // A negative assertion: a non-event cannot be polled.
      await Bun.sleep(20);
      expect(client.archiveTaskAsks).toHaveLength(1);
      expect(store.getState().older.open).toBe(false);
    } finally {
      detach();
    }
  });

  test("closing the Work screen closes Older", async () => {
    fake = fakeHistory();
    const client = new ScriptedClient(ONLINE);
    const store = new Store(client);
    const detach = store.attach();
    try {
      store.openWork();
      store.toggleOlder();
      await pollUntil(() => store.getState().older.list?.kind === "ok", "page one");
      store.dismissLayer();
      fake.settle(store);
      expect(store.getState().work).toBe(false);
      expect(store.getState().older).toMatchObject({ open: false, list: null });
    } finally {
      detach();
    }
  });

  test("an answer for filters since replaced lands nowhere", async () => {
    fake = fakeHistory();
    const client = new ScriptedClient(ONLINE);
    const held: Array<() => void> = [];
    client.onArchiveTasks = (request) =>
      new Promise((resolve) => {
        const id = request.outcome === "failed" ? "new" : "old";
        held.push(() => resolve({ ok: true, tasks: [archivedRow(id)], total: 1, next: null }));
      });
    const store = new Store(client);
    const detach = store.attach();
    try {
      store.openWork();
      store.toggleOlder();
      await pollUntil(() => held.length === 1, "page one");
      store.pickOlder({ outcome: "failed" });
      await pollUntil(() => held.length === 2, "the filtered read");
      held[1]?.();
      await pollUntil(() => store.getState().older.list?.kind === "ok", "the filtered answer");
      held[0]?.();
      // A negative assertion: a stale answer is dropped, which no state change shows.
      await Bun.sleep(20);
      const list = store.getState().older.list;
      expect(list?.kind === "ok" ? list.tasks.map((row) => row.task.id) : list).toEqual(["new"]);
    } finally {
      detach();
    }
  });

  test("a moved archivist seat drops the list and reads page one again", async () => {
    fake = fakeHistory();
    const client = new ScriptedClient(ONLINE);
    const store = new Store(client);
    const detach = store.attach();
    try {
      store.openWork();
      store.toggleOlder();
      await pollUntil(() => store.getState().older.list?.kind === "ok", "page one");
      client.emit({ archivist: archivistEntry("arch-2") });
      await pollUntil(() => client.archiveTaskAsks.length === 2, "the read at the new seat");
      expect(store.getState().older.deviceId).toBe("arch-2");
    } finally {
      detach();
    }
  });

  test("a pick while the socket is down waits for it to open", async () => {
    fake = fakeHistory();
    const client = new ScriptedClient(ONLINE);
    const store = new Store(client);
    const detach = store.attach();
    try {
      store.openWork();
      store.toggleOlder();
      await pollUntil(() => store.getState().older.list?.kind === "ok", "page one");
      client.emit({ status: "retrying" });
      store.pickOlder({ outcome: "failed" });
      expect(store.getState().older.list).toBeNull();
      expect(client.archiveTaskAsks).toHaveLength(1);
      client.emit({ status: "open" });
      await pollUntil(() => client.archiveTaskAsks.length === 2, "the read once open");
      expect(client.archiveTaskAsks[1]).toEqual({ limit: 20, outcome: "failed" });
    } finally {
      detach();
    }
  });

  test("a pick cancels a search still waiting on typing", async () => {
    fake = fakeHistory();
    const client = new ScriptedClient(ONLINE);
    const store = new Store(client);
    const detach = store.attach();
    try {
      store.openWork();
      store.toggleOlder();
      await pollUntil(() => client.archiveTaskAsks.length === 1, "page one");
      store.searchOlder("fix");
      store.pickOlder({ outcome: "failed" });
      await pollUntil(() => client.archiveTaskAsks.length === 2, "the pick's read");
      // A negative assertion: the search's timer was cancelled, so no second read follows.
      await Bun.sleep(OLDER_SEARCH_MS + 50);
      expect(client.archiveTaskAsks).toEqual([{ limit: 20 }, { limit: 20, outcome: "failed", title: "fix" }]);
    } finally {
      detach();
    }
  });

  test("closing the section drops its list, and reopening reads with the filters as they stand", async () => {
    fake = fakeHistory();
    const client = new ScriptedClient(ONLINE);
    const store = new Store(client);
    const detach = store.attach();
    try {
      store.openWork();
      store.toggleOlder();
      await pollUntil(() => client.archiveTaskAsks.length === 1, "page one");
      store.searchOlder("deploy");
      store.toggleOlder();
      expect(store.getState().older).toMatchObject({ open: false, list: null });
      store.toggleOlder();
      await pollUntil(() => client.archiveTaskAsks.length === 2, "the reopen's read");
      expect(client.archiveTaskAsks[1]).toEqual({ limit: 20, title: "deploy" });
      // A negative assertion: the closed section's timer was cancelled.
      await Bun.sleep(OLDER_SEARCH_MS + 50);
      expect(client.archiveTaskAsks).toHaveLength(2);
    } finally {
      detach();
    }
  });

  test("a read-on that fails partway keeps Load older on offer with nothing shown", async () => {
    fake = fakeHistory();
    const client = new ScriptedClient(ONLINE);
    client.onQueue = async () => ({ tasks: [{ ...QUEUED, id: "a-0", state: "done" }], at: 1 });
    const cursor = { endedAt: 1, createdAt: 0, id: "a-0" };
    client.onArchiveTasks = async (request) =>
      request.before === undefined
        ? { ok: true, tasks: rows("a", 1), total: 5, next: cursor }
        : { ok: false, code: "internal_error", message: "boom" };
    const store = new Store(client);
    const detach = store.attach();
    try {
      store.openWork();
      await pollUntil(() => store.getState().queueView?.kind === "ok", "the live queue");
      store.toggleOlder();
      await pollUntil(() => {
        const list = store.getState().older.list;
        return list?.kind === "ok" && list.moreError !== null;
      }, "the read-on's failure");
      const view = deriveOlder(store.getState(), Date.now());
      expect(view?.rows).toEqual([]);
      expect(view?.more).toEqual({ loading: false });
      expect(view?.moreError).toBe("The archivist couldn't read its task history.");
    } finally {
      detach();
    }
  });

  test("the read-on stops at its cap, and at a page that adds nothing", async () => {
    fake = fakeHistory();
    const client = new ScriptedClient(ONLINE);
    client.onQueue = async () => ({
      tasks: Array.from({ length: 30 }, (_, i) => ({ ...QUEUED, id: `a-${i}`, state: "done" as const })),
      at: 1,
    });
    let page = 0;
    client.onArchiveTasks = async () => {
      const at = page;
      page += 1;
      return {
        ok: true,
        tasks: [archivedRow(`a-${at}`)],
        total: 50,
        next: { endedAt: 1, createdAt: 0, id: `a-${at}` },
      };
    };
    const store = new Store(client);
    const detach = store.attach();
    try {
      store.openWork();
      await pollUntil(() => store.getState().queueView?.kind === "ok", "the live queue");
      store.toggleOlder();
      await pollUntil(() => store.getState().older.list?.kind === "ok", "the capped read");
      expect(client.archiveTaskAsks).toHaveLength(OLDER_READ_ON_MAX + 1);
      expect(deriveOlder(store.getState(), Date.now())?.more).toEqual({ loading: false });

      client.onArchiveTasks = async () => ({
        ok: true,
        tasks: [],
        total: 50,
        next: { endedAt: 1, createdAt: 0, id: "x" },
      });
      client.archiveTaskAsks.length = 0;
      store.toggleOlder();
      store.toggleOlder();
      await pollUntil(() => store.getState().older.list?.kind === "ok", "the empty page");
      expect(client.archiveTaskAsks).toHaveLength(1);
    } finally {
      detach();
    }
  });

  test("an Older sheet left up when the layout changes is closed through history", async () => {
    fake = fakeHistory();
    const client = new ScriptedClient(ONLINE);
    const store = new Store(client);
    const detach = store.attach();
    try {
      store.setWide(true);
      store.toggleOlder();
      await pollUntil(() => store.getState().older.list?.kind === "ok", "page one");
      store.openOlderSheet("dates");
      store.setWide(false);
      fake.settle(store);
      expect(store.getState().older.sheet).toBeNull();
    } finally {
      detach();
    }
  });
});

describe("the not-before choice", () => {
  let timers: ReturnType<typeof captureTimers>;

  beforeEach(() => {
    timers = captureTimers();
  });

  afterEach(() => timers.restore());

  test("is resolved at the press and written on the spec, then cleared once queued", async () => {
    const client = new ScriptedClient();
    const store = new Store(client, { ...DEFAULT_FORM, prompt: "fix it" });
    store.setNotBefore({ kind: "in", ms: 7_200_000 });
    const before = Date.now();
    await store.spawn();
    const after = Date.now();
    const { notBefore } = firstCreate(client).spec;
    expect(notBefore).toBeGreaterThanOrEqual(before + 7_200_000);
    expect(notBefore).toBeLessThanOrEqual(after + 7_200_000);
    expect(store.getState().notBefore).toBeNull();
  });

  test("the route preview goes while a time is set and is asked again once the queued task clears it", async () => {
    const client = new ScriptedClient();
    const store = new Store(client, { ...DEFAULT_FORM, prompt: "fix it" });
    const detach = store.attach();
    try {
      await until(() => store.getState().preview?.kind === "ok", "the first preview");
      store.setNotBefore({ kind: "in", ms: 7_200_000 });
      await until(() => store.getState().preview === null, "the preview dropped while a time is set");
      const asked = client.previews.length;
      await store.spawn();
      expect(store.getState().notBefore).toBeNull();
      await until(() => client.previews.length > asked, "the preview asked again");
      await until(() => store.getState().preview?.kind === "ok", "the preview back");
    } finally {
      detach();
    }
  });

  test("none leaves the field off the spec", async () => {
    const client = new ScriptedClient();
    const store = new Store(client, { ...DEFAULT_FORM, prompt: "fix it" });
    await store.spawn();
    expect(firstCreate(client).spec).not.toHaveProperty("notBefore");
  });

  test("a picked time that has passed is refused, nothing is queued, and the choice stays", async () => {
    const client = new ScriptedClient();
    const store = new Store(client, { ...DEFAULT_FORM, prompt: "fix it" });
    store.setNotBefore({ kind: "at", at: Date.now() - 60_000 });
    await store.spawn();
    expect(client.creates).toEqual([]);
    expect(store.getState().verdict?.kind).toBe("unqueued");
    expect(store.getState().notBefore?.kind).toBe("at");
  });

  test("Start now with a time set is refused, nothing is queued", async () => {
    const client = new ScriptedClient();
    const store = new Store(client, { ...DEFAULT_FORM, prompt: "fix it" });
    store.setNotBefore({ kind: "in", ms: 3_600_000 });
    await store.startNow();
    expect(client.creates).toEqual([]);
    expect(client.runNows).toEqual([]);
    expect(store.getState().verdict?.kind).toBe("unqueued");
  });
});

describe("a repeat", () => {
  /** dev-a leads; `capabilities` is what it advertises. */
  const fleet = (capabilities: string[] = [CAPABILITIES.repeat]): ScriptedClient =>
    new ScriptedClient({ machines: [autoMachine("dev-a", { capabilities }), autoMachine("dev-b")] });
  const form = { ...DEFAULT_FORM, prompt: "triage the CI failures" };
  const daily = { ...REPEAT_DRAFT, kind: "daily", at: "09:00" } as const;

  test("is converted at the press in this device's zone and written beside its first slot, then cleared", async () => {
    const client = fleet();
    const store = new Store(client, form);
    store.setRepeat(daily);
    const before = Date.now();
    await store.spawn();
    const { repeat, notBefore } = firstCreate(client).spec;
    expect(repeat).toMatchObject({ timeZone: localTimeZone(), recurrenceRules: [{ frequency: "daily" }] });
    expect(repeat?.start.slice(11)).toBe("09:00:00");
    // The first run waits on the schedule's first slot from the press on: a slot, after the press, with none between.
    // Read against the written slot, not `before`, so a press that crosses 09:00 can't race it.
    if (repeat === undefined || notBefore === undefined) throw new Error("no repeat written");
    expect(nextSlot(repeat, notBefore - 1)).toBe(notBefore);
    expect(notBefore).toBeGreaterThanOrEqual(before);
    expect(notBefore - before).toBeLessThanOrEqual(86_400_000 + 3_600_000);
    expect(store.getState().repeat).toBeNull();
  });

  test("every N hours runs first at once, or at Not before, and counts from there", async () => {
    const client = fleet();
    const store = new Store(client, form);
    store.setRepeat({ ...REPEAT_DRAFT, kind: "hours", every: "6" });
    await store.spawn();
    const now = firstCreate(client).spec;
    expect(now.repeat?.recurrenceRules).toEqual([{ frequency: "hourly", interval: 6 }]);
    expect(now).not.toHaveProperty("notBefore");

    const later = fleet();
    const deferred = new Store(later, form);
    deferred.setRepeat({ ...REPEAT_DRAFT, kind: "hours", every: "6" });
    deferred.setNotBefore({ kind: "at", at: Date.parse("2099-01-01T10:00:00Z") });
    await deferred.spawn();
    const spec = firstCreate(later).spec;
    expect(spec.notBefore).toBe(Date.parse("2099-01-01T10:00:00Z"));
    if (spec.repeat === undefined) throw new Error("no repeat written");
    expect(nextSlot(spec.repeat, Date.parse("2099-01-01T10:00:00Z"))).toBe(Date.parse("2099-01-01T16:00:00Z"));
  });

  test("is refused, nothing queued and the draft kept: a leader that can't repeat, files, a long prompt, Start now", async () => {
    const older = fleet([]);
    const store = new Store(older, form);
    store.setRepeat(daily);
    expect(deriveView(store.getState(), Date.now()).button).toMatchObject({ label: "Can't repeat", enabled: false });
    await store.spawn();
    expect(older.creates).toEqual([]);
    expect(store.getState().verdict).toMatchObject({ kind: "unqueued" });
    expect(store.getState().repeat).toEqual(daily);

    const long = fleet();
    const wordy = new Store(long, { ...form, prompt: "x".repeat(REPEAT_LIMITS.prompt + 1) });
    wordy.setRepeat(daily);
    await wordy.spawn();
    expect(long.creates).toEqual([]);
    expect(wordy.getState().verdict).toMatchObject({ kind: "unqueued" });

    // Its first run waits on a slot, which Start now would contradict.
    const split = fleet([CAPABILITIES.repeat, CAPABILITIES.runNow]);
    const starting = new Store(split, form);
    starting.setRepeat(daily);
    expect(deriveView(starting.getState(), Date.now()).startNow).toBe(false);
    await starting.startNow();
    expect(split.creates).toEqual([]);
    expect(split.runNows).toEqual([]);
  });

  test("Stop repeating amends repeat to null and merges the run; under a leader that can't, nothing is sent", async () => {
    const run: Task = { ...QUEUED, id: "s-1", spec: { ...QUEUED.spec, repeat: DAILY_RULE } };
    const client = fleet();
    client.onQueue = async () => ({ tasks: [run], holds: [], at: 1 });
    client.onAmend = async () => ({ task: { ...QUEUED, id: "s-1", repeatEnd: "cleared" } });
    const store = new Store(client);
    store.openWork();
    await until(() => store.getState().queueView?.kind === "ok", "the queue read");
    await store.stopRepeating("s-1");
    expect(client.amends).toEqual([{ taskId: "s-1", repeat: null }]);
    expect(store.getState().queueView).toMatchObject({ tasks: [{ id: "s-1", repeatEnd: "cleared" }] });
    expect(store.getState().workNotice).toBeNull();

    const older = fleet([]);
    const kept = new Store(older);
    await kept.stopRepeating("s-1");
    expect(older.amends).toEqual([]);
    expect(kept.getState().workNotice).toContain("can't repeat");
  });
});

describe("a Codex pick", () => {
  /** dev-a leads; `capabilities` is what it advertises. */
  const fleet = (capabilities: string[] = [CAPABILITIES.codex]): ScriptedClient =>
    new ScriptedClient({
      machines: [
        autoMachine("dev-a", { capabilities: [...capabilities, CAPABILITIES.codexFamilies] }),
        autoMachine("dev-b"),
      ],
    });
  const form = { ...DEFAULT_FORM, prompt: "fix it" };
  const codex = { agent: "codex", model: "sol" } as const;

  test("writes agent codex beside the model at auto, and a Claude pick writes no agent", async () => {
    const client = fleet();
    const store = new Store(client, form);
    store.setModel(codex);
    store.setAutonomy("auto");
    expect(deriveView(store.getState(), 0).modelEffortTile).toMatchObject({ value: "Sol", tag: "Codex" });
    await store.spawn();
    expect(firstCreate(client).spec).toMatchObject({ agent: "codex", model: "sol", autonomy: "auto" });

    const claude = fleet();
    await new Store(claude, form).spawn();
    expect(firstCreate(claude).spec).not.toHaveProperty("agent");
    expect(deriveView(new Store(claude, form).getState(), 0).modelEffortTile.tag).toBeNull();
  });

  test("previews with its level, asking again when the level moves; a Claude pick's preview carries none", async () => {
    const client = fleet([CAPABILITIES.codex, CAPABILITIES.codexCheckpoint, CAPABILITIES.codexSteer]);
    const store = new Store(client, form);
    store.setModel(codex);
    await until(() => client.previews.length === 1, "the Codex pick's preview");
    store.setAutonomy("steer");
    await until(() => client.previews.length === 2, "the preview at steer");
    expect(client.previews.at(-1)).toMatchObject({ agent: "codex", autonomy: "steer", plan: true });

    const claude = fleet([CAPABILITIES.codex, CAPABILITIES.codexSteer]);
    const claudeStore = new Store(claude, form);
    claudeStore.setAutonomy("steer");
    await claudeStore.refreshPreview();
    expect(claude.previews.at(-1)).not.toHaveProperty("autonomy");
    expect(claude.previews.at(-1)).not.toHaveProperty("plan");
  });

  test("is refused before anything is written at steer or checkpoint to a leader that can't run it, or to one without Codex", async () => {
    const client = fleet([CAPABILITIES.codex, CAPABILITIES.codexCheckpoint]);
    const store = new Store(client, form);
    store.setModel(codex);
    store.setAutonomy("steer");
    const view = deriveView(store.getState(), 0);
    expect(view.formStatus).toBe(
      "The scheduler's leader doesn't run Codex at Plan autonomy yet. Pick Checkpoint, or update seanced on its machine",
    );
    expect(view.button.label).toBe("Codex can't Plan");
    await store.spawn();
    expect(client.creates).toEqual([]);

    // Plan goes to a leader advertising codexSteer.
    const steering = fleet([CAPABILITIES.codex, CAPABILITIES.codexCheckpoint, CAPABILITIES.codexSteer]);
    const steeringStore = new Store(steering, form);
    steeringStore.setModel(codex);
    steeringStore.setAutonomy("steer");
    expect(deriveView(steeringStore.getState(), 0).formStatus ?? "").not.toContain("Codex");
    await steeringStore.spawn();
    expect(firstCreate(steering).spec).toMatchObject({ agent: "codex", autonomy: "steer" });

    // Checkpoint, the default, goes to a leader advertising codexCheckpoint…
    store.setAutonomy("checkpoint");
    expect(deriveView(store.getState(), 0).formStatus ?? "").not.toContain("Codex");
    await store.spawn();
    expect(firstCreate(client).spec.agent).toBe("codex");
    // The default level is written as no level, which every reader takes for checkpoint.
    expect(firstCreate(client).spec).not.toHaveProperty("autonomy");

    // …and never to one that places a Codex task at auto only.
    const item8 = fleet();
    const item8Store = new Store(item8, form);
    item8Store.setModel(codex);
    item8Store.setAutonomy("checkpoint");
    const refused = deriveView(item8Store.getState(), 0);
    expect(refused.formStatus).toBe(
      "The scheduler's leader runs Codex only at Auto autonomy. Pick Auto, or update seanced on its machine",
    );
    expect(refused.button.label).toBe("Codex needs Auto");
    await item8Store.spawn();
    expect(item8.creates).toEqual([]);

    const old = fleet([]);
    const oldStore = new Store(old, form);
    oldStore.setModel(codex);
    oldStore.setAutonomy("auto");
    expect(deriveView(oldStore.getState(), 0).formStatus).toContain("doesn't run Codex tasks yet");
    await oldStore.spawn();
    expect(old.creates).toEqual([]);
    // The pick is kept, for a retry once the leader updates.
    expect(oldStore.getState().form).toMatchObject(codex);
  });

  test("with files, goes only to a leader advertising codexAttachments, the manifest beside agent codex", async () => {
    const shot = (): File => new File(["png bytes"], "shot.png", { type: "image/png" });
    const takesFiles = [CAPABILITIES.codex, CAPABILITIES.codexCheckpoint, CAPABILITIES.attachments];
    const older = fleet(takesFiles);
    const olderStore = new Store(older, form);
    olderStore.setModel(codex);
    olderStore.addFiles([shot()]);
    const refused = deriveView(olderStore.getState(), 0);
    expect(refused.formStatus).toBe(
      "The scheduler's leader can't give Codex tasks files yet. Update seanced on its machine, or remove the files",
    );
    expect(refused.button).toMatchObject({ label: "Can't attach files", enabled: false });
    await olderStore.spawn();
    expect(older.creates).toEqual([]);

    // A leader that takes no files at all keeps the attachments' own words.
    const none = new Store(fleet([CAPABILITIES.codex, CAPABILITIES.codexCheckpoint]), form);
    none.setModel(codex);
    none.addFiles([shot()]);
    expect(deriveView(none.getState(), 0).formStatus).toContain("doesn't take attachments yet");

    const current = fleet([...takesFiles, CAPABILITIES.codexAttachments]);
    const store = new Store(current, form);
    store.setModel(codex);
    store.addFiles([shot()]);
    expect(deriveView(store.getState(), 0).formStatus ?? "").not.toContain("Codex");
    await store.spawn();
    const created = firstCreate(current).spec;
    expect(created.agent).toBe("codex");
    expect(created.attachments?.map(({ name, type }) => ({ name, type }))).toEqual([
      { name: "shot.png", type: "image/png" },
    ]);
  });

  test("a retry of an unqueued Codex task with files meets the leader's codexAttachments again", async () => {
    const takes = [CAPABILITIES.codex, CAPABILITIES.codexCheckpoint, CAPABILITIES.attachments];
    const client = fleet([...takes, CAPABILITIES.codexAttachments]);
    client.onCreate = async () => ({ ok: false, code: "rate_limited" });
    const store = new Store(client, form);
    const detach = store.attach();
    store.setModel(codex);
    store.addFiles([new File(["png bytes"], "shot.png", { type: "image/png" })]);
    await store.spawn();
    const verdict = store.getState().verdict;
    if (verdict?.kind !== "unqueued") throw new Error("no verdict");
    expect(client.creates).toHaveLength(1);

    client.emit({ machines: [autoMachine("dev-a", { capabilities: takes }), autoMachine("dev-b")] });
    await store.retryEnqueue(verdict);
    expect(client.creates).toHaveLength(1);
    const refused = store.getState().verdict;
    expect(refused).toMatchObject({ kind: "unqueued", retry: verdict.retry });
    expect(refused?.kind === "unqueued" ? refused.message : "").toContain("can't give Codex tasks files yet");
    detach();
  });

  test("asks the route preview about files beside a Codex pick only of a leader that takes them", async () => {
    const takes = [CAPABILITIES.codex, CAPABILITIES.codexCheckpoint, CAPABILITIES.attachments];
    const shot = (): File => new File(["png bytes"], "shot.png", { type: "image/png" });
    const older = fleet(takes);
    const olderStore = new Store(older, form);
    olderStore.attach();
    olderStore.setModel(codex);
    olderStore.addFiles([shot()]);
    older.previews.length = 0;
    await olderStore.refreshPreview();
    expect(older.previews).toEqual([]);
    expect(olderStore.getState().preview).toBeNull();

    const current = fleet([...takes, CAPABILITIES.codexAttachments]);
    const store = new Store(current, form);
    store.attach();
    store.setModel(codex);
    store.addFiles([shot()]);
    current.previews.length = 0;
    await store.refreshPreview();
    expect(current.previews.at(-1)).toMatchObject({ attachments: true });
  });

  test("picking the other agent's model keeps an effort both offer", () => {
    const store = new Store(fleet(), { ...form, effort: "high" });
    store.setModel(codex);
    expect(store.getState().form.effort).toBe("high");
    store.setModel({ agent: "claude", model: "opus" });
    expect(store.getState().form).toMatchObject({ agent: "claude", effort: "high" });
  });

  test("a held Codex task is checked against the leader when sent, not when held", async () => {
    const old = fleet([]);
    old.emit({ status: "retrying", registrySettled: false });
    const store = new Store(old, form);
    store.setModel(codex);
    store.setAutonomy("auto");
    store.attach();
    await store.spawn();
    expect(store.getState().held).toHaveLength(1);
    old.emit({ status: "open", registrySettled: true });
    await until(() => store.getState().held[0]?.failure !== null, "the send-time check");
    expect(store.getState().held[0]?.failure).toContain("doesn't run Codex tasks yet");
    expect(old.creates).toEqual([]);

    const current = fleet();
    current.emit({ status: "retrying", registrySettled: false });
    const sent = new Store(current, form);
    sent.setModel(codex);
    sent.setAutonomy("auto");
    sent.attach();
    await sent.spawn();
    current.emit({ status: "open", registrySettled: true });
    await until(() => current.creates.length === 1, "the held send");
    expect(firstCreate(current).spec.agent).toBe("codex");
  });
});
