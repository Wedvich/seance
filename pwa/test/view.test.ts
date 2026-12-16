import { describe, expect, test } from "bun:test";
import { deriveFleet } from "../src/fleet-view.ts";
import type { PickedFile } from "../src/attachments.ts";
import { REPEAT_DRAFT } from "../src/repeat-form.ts";
import { matchesFilter } from "../src/sheet-filter.ts";
import { CAPABILITIES, type Decision, type ExclaveInfo, type Machine, type RelayState } from "@seance/shared";
import {
  CLOSED_OLDER,
  DEFAULT_FORM,
  HELD_MAX,
  AVAILABILITY_IDLE,
  CUSTODIAN_CONTROL_IDLE,
  OFFERED_EFFORTS_BY_AGENT,
  RESCAN_IDLE,
  type PersistedForm,
  type PreviewState,
  type SessionsView,
  NO_STARS,
} from "../src/state.ts";
import {
  canDrainNow,
  canSoftClose,
  deriveCloseAvailability,
  deriveDrainAvailability,
  deriveModelEffortSheet,
  derivePinProblem,
  deriveReportedAvailability,
  deriveView,
  effortForPick,
  failedBody,
  formatSeen,
  pinsAfterMachinePick,
  previewAsked,
  repoRows,
  resolveRepo,
  scopedRepos,
  type AppState,
  type Dot,
  type PairTile,
  type PickRow,
  type ViewModel,
} from "../src/view.ts";

const NOW = 1_800_000_000_000;

function machine(overrides: Partial<Machine> = {}): Machine {
  return {
    deviceId: "dev-1",
    name: "MacBook Pro",
    platform: "darwin",
    repos: [
      { name: "seance", path: "/Users/martin/repos/seance", defaultBranch: "main", origin: "github.com/acme/seance" },
      {
        name: "pengefix",
        path: "/Users/martin/repos/pengefix",
        defaultBranch: "main",
        origin: "github.com/acme/pengefix",
      },
    ],
    scannedAt: NOW,
    lastSeen: NOW,
    connected: true,
    ...overrides,
  };
}

const exclave = (id: string, accountId: string | null = id): ExclaveInfo => ({
  id,
  authOk: accountId !== null,
  accountId,
  email: accountId === null ? undefined : `${id}@acme.dev`,
  extraUsageEnabled: null,
  skills: [],
});

function relay(overrides: Partial<RelayState> = {}): RelayState {
  const machines = overrides.machines ?? [machine()];
  return {
    status: "open",
    rejection: null,
    archivist: null,
    machines,
    registrySize: machines.length,
    ignored: 0,
    unbound: 0,
    skewed: 0,
    settling: false,
    registrySettled: true,
    scheduler: { kind: "none" },
    fleetQuota: [],
    ...overrides,
  };
}

function state(overrides: Partial<AppState> = {}, form: Partial<PersistedForm> = {}): AppState {
  return {
    relay: relay(),
    form: { ...DEFAULT_FORM, ...form },
    autonomy: "checkpoint",
    notBefore: null,
    repeat: null,
    ref: { ref: "", url: "" },
    labelling: null,
    promptUndo: null,
    sheet: null,
    settings: false,
    fleet: false,
    history: null,
    spawning: false,
    rescan: RESCAN_IDLE,
    availability: AVAILABILITY_IDLE,
    custodian: CUSTODIAN_CONTROL_IDLE,
    verdict: null,
    held: [],
    preview: null,
    sessions: {},
    work: false,
    workColumn: true,
    wide: false,
    queueView: null,
    focusedTask: null,
    taskAction: null,
    workNotice: null,
    startNowRefusal: null,
    pausing: false,
    accountOpen: null,
    limiting: false,
    discarding: false,
    accounts: { aliases: {}, nameable: true, saving: null, renaming: null, notice: null },
    stars: NO_STARS,
    attachments: [],
    attachNotice: null,
    heldDropped: [],
    awaitingUploads: false,
    archiveStatus: null,
    older: CLOSED_OLDER,
    ...overrides,
  };
}

function sessions(count: number): SessionsView {
  return {
    sessions: Array.from({ length: count }, (_unused, index) => ({
      window: `w-${index}`,
      repo: "seance",
      path: "/Users/martin/repos/seance",
    })),
    at: NOW,
  };
}

describe("formatSeen", () => {
  test("coarsens by magnitude", () => {
    expect(formatSeen(NOW, NOW)).toBe("just now");
    expect(formatSeen(NOW - 90_000, NOW)).toBe("1m ago");
    expect(formatSeen(NOW - 2 * 3_600_000, NOW)).toBe("2h ago");
    expect(formatSeen(NOW - 3 * 86_400_000, NOW)).toBe("3d ago");
  });

  test("never renders a negative age from clock skew", () => {
    expect(formatSeen(NOW + 60_000, NOW)).toBe("just now");
  });
});

describe("banner and button", () => {
  // A cold launch with no relay: no registry seen, so no repo to hold a task for.
  test("relay down before any registry blocks the spawn and keeps the prompt", () => {
    const down = relay({ status: "retrying", machines: [], registrySize: 0, registrySettled: false });
    const view = deriveView(state({ relay: down }, { prompt: "do the thing" }), NOW);
    expect(view.banner?.title).toBe("Relay unreachable");
    expect(view.banner?.body).toContain("until the app has reached the relay once");
    expect(view.button).toEqual({ label: "Waiting for the relay", enabled: false, busy: false });
    expect(view.meta).toBe("relay unreachable · retrying");
    expect(view.relayLine).toBe("relay unreachable · retrying");
  });

  test("relay down after a registry holds the task on the phone instead", () => {
    const view = deriveView(state({ relay: relay({ status: "retrying", registrySettled: false }) }), NOW);
    expect(view.banner?.body).toContain("kept on this phone");
    expect(view.button).toEqual({ label: "Queue when connected", enabled: true, busy: false });
    expect(view.formStatus).toBe("Not connected — a task you queue waits on this phone");
    // The leader's capability is read when the task is sent.
    expect(view.reportedAvailable).toBe(true);
  });

  // Not "unreachable · retrying": nothing is dialled until the phone has a network again.
  test("an offline phone says so, and still holds a task once it has seen a registry", () => {
    const cold = relay({ status: "offline", settling: false, machines: [], registrySize: 0, registrySettled: false });
    const coldView = deriveView(state({ relay: cold }), NOW);
    expect(coldView.button).toEqual({ label: "Waiting for network", enabled: false, busy: false });
    expect(coldView.banner?.title).toBe("Offline");
    expect(coldView.banner?.body).toContain("Your prompt is kept");

    const view = deriveView(
      state({ relay: relay({ status: "offline", settling: false, registrySettled: false }) }),
      NOW,
    );
    expect(view.meta).toBe("offline · waiting for network");
    expect(view.relayLine).toBe("offline · waiting for network");
    expect(view.relayState).toBe("offline");
    expect(view.banner?.body).toContain("kept here and sent then");
    expect(view.button).toEqual({ label: "Queue when connected", enabled: true, busy: false });
    expect(view.formStatus).toBe("Offline — a task you queue waits on this phone");
  });

  test("a full hold blocks another, and the footer says what to do", () => {
    const task = {
      id: "t-held",
      spec: { repo: "github.com/acme/app", mode: "worktree" as const },
      state: "queued" as const,
      createdAt: 1,
    };
    const held = Array.from({ length: HELD_MAX }, (_, i) => ({
      task: { ...task, id: `t-${i}` },
      files: [],
      failure: null,
      sending: false,
    }));
    const view = deriveView(state({ relay: relay({ status: "retrying" }), held }), NOW);
    expect(view.button).toEqual({ label: "Too many held", enabled: false, busy: false });
    expect(view.formStatus).toBe(`${HELD_MAX} tasks are held already. Discard one to hold another`);
    expect(view.held).toHaveLength(HELD_MAX);
  });

  test("a held row shows the prompt's first line, its repo path and why it waits", () => {
    const task = {
      id: "t-held",
      spec: { repo: "github.com/acme/app", mode: "worktree" as const, prompt: "port the pane\nand more" },
      state: "queued" as const,
      createdAt: 1,
    };
    const held = [
      { task, files: [], failure: null, sending: false },
      {
        task: { ...task, id: "t-2", spec: { ...task.spec, prompt: "" } },
        files: [],
        failure: "Refused.",
        sending: false,
      },
      // Named as the Work screen names it: the first line with text, not a blank one.
      {
        task: { ...task, id: "t-3", spec: { ...task.spec, prompt: "\n  then this" } },
        files: [],
        failure: null,
        sending: false,
      },
    ];
    const view = deriveView(state({ relay: relay({ status: "retrying" }), held }), NOW);
    expect(view.held).toEqual([
      {
        taskId: "t-held",
        title: "port the pane",
        repo: "acme/app",
        status: "Waiting for the relay",
        failed: false,
        sending: false,
      },
      { taskId: "t-2", title: "acme/app", repo: "acme/app", status: "Refused.", failed: true, sending: false },
      {
        taskId: "t-3",
        title: "then this",
        repo: "acme/app",
        status: "Waiting for the relay",
        failed: false,
        sending: false,
      },
    ]);
  });

  // A refresh and every resume start here, and the screen must not shout on the way in.
  test("a settling relay reads as connecting, with no banner and no red dot", () => {
    const settling = relay({ status: "connecting", settling: true, machines: [], registrySize: 0 });
    const view = deriveView(state({ relay: settling }), NOW);
    expect(view.banner).toBeNull();
    expect(view.meta).toBe("connecting…");
    expect(view.relayLine).toBe("connecting…");
    expect(view.relayState).toBe("connecting");
    expect(view.button).toEqual({ label: "Connecting…", enabled: false, busy: false });
  });

  // A resume's re-dial: a task held in it goes out within a second, so the button doesn't flicker.
  test("a settling relay after a registry keeps the plain Queue", () => {
    const view = deriveView(state({ relay: relay({ status: "connecting", settling: true }) }), NOW);
    expect(view.button).toEqual({ label: "Queue", enabled: true, busy: false });
    expect(view.formStatus).toBeNull();
  });

  test("a rejected token is reported as such, not as an unreachable relay", () => {
    const view = deriveView(state({ relay: relay({ status: "rejected", rejection: "unauthorized" }) }), NOW);
    expect(view.meta).toBe("bearer token rejected");
    expect(view.relayLine).toBe("bearer token rejected");
    expect(view.banner?.opensSettings).toBe(true);
    expect(view.button.enabled).toBe(false);
  });

  test("an empty registry reads as a fresh install", () => {
    const view = deriveView(state({ relay: relay({ machines: [], registrySize: 0 }) }), NOW);
    expect(view.banner?.title).toBe("No machines yet");
    expect(view.banner?.tone).toBe("fg2");
    expect(view.button.label).toBe("No machines registered");
  });

  // The distinction that matters: entries exist, so this is a wrong key rather
  // than a machine that was never installed.
  test("entries that none decrypt read as a key mismatch", () => {
    const view = deriveView(state({ relay: relay({ machines: [], registrySize: 2, ignored: 2 }) }), NOW);
    expect(view.banner?.title).toBe("Key mismatch");
    expect(view.banner?.body).toContain("2 machines are registered");
    expect(view.banner?.opensSettings).toBe(true);
    expect(view.button.label).toBe("Check your key");
  });

  test("a partial mismatch stays silent apart from the footnote", () => {
    const view = deriveView(state({ relay: relay({ machines: [machine()], registrySize: 2, ignored: 1 }) }), NOW);
    expect(view.banner).toBeNull();
    expect(view.ignoredNote).toBe("1 entry ignored (key mismatch)");
    expect(view.relayLine).toBe("connected");
    expect(view.button.enabled).toBe(true);
  });

  // Entries the app has not decrypted yet must not read as a wrong key: nothing
  // has failed to open, the list is simply not built.
  test("entries not yet decrypted are not reported as a key mismatch", () => {
    const view = deriveView(state({ relay: relay({ machines: [], registrySize: 2, ignored: 0 }) }), NOW);
    expect(view.banner?.title).toBe("No machines listed");
    expect(view.banner?.tone).toBe("fg2");
    expect(view.banner?.opensSettings).toBe(false);
    expect(view.button.label).toBe("No machines listed");
  });

  test("an undecryptable entry beside an unreadable one still reads as a key mismatch", () => {
    const view = deriveView(state({ relay: relay({ machines: [], registrySize: 2, ignored: 1 }) }), NOW);
    expect(view.banner?.title).toBe("Key mismatch");
    expect(view.banner?.body).toContain("1 machine is registered");
  });

  // A swapped pairing is not a key problem either: the PSK opened nothing
  // wrong, the relay's bearer token was used to re-file a blob.
  test("entries filed under the wrong machine are reported as tampering, not a key mismatch", () => {
    const view = deriveView(state({ relay: relay({ machines: [], registrySize: 1, unbound: 1 }) }), NOW);
    expect(view.banner?.title).toBe("Registry tampered");
    expect(view.banner?.body).toContain("1 entry is filed under a machine it does not belong to");
    expect(view.banner?.opensSettings).toBe(false);
    expect(view.button.label).toBe("Registry tampered");
  });

  test("a partial swapped pairing gets its own footnote", () => {
    const view = deriveView(state({ relay: relay({ machines: [machine()], registrySize: 2, unbound: 1 }) }), NOW);
    expect(view.banner).toBeNull();
    expect(view.ignoredNote).toBe("1 entry dropped (filed under the wrong machine)");
    expect(view.button.enabled).toBe(true);
  });

  // Skew is not a key problem: "check the pre-shared key" over a blob this key
  // just opened sends someone to rotate a credential that is correct.
  test("entries this build cannot read are reported as version skew, not a key mismatch", () => {
    const view = deriveView(state({ relay: relay({ machines: [], registrySize: 2, skewed: 2 }) }), NOW);
    expect(view.banner?.title).toBe("Version mismatch");
    expect(view.banner?.body).toContain("2 machines are registered");
    expect(view.banner?.opensSettings).toBe(false);
    expect(view.button.label).toBe("Version mismatch");
  });

  test("partial skew gets its own footnote, apart from the key mismatch one", () => {
    const view = deriveView(
      state({ relay: relay({ machines: [machine()], registrySize: 3, ignored: 1, skewed: 1 }) }),
      NOW,
    );
    expect(view.banner).toBeNull();
    expect(view.ignoredNote).toBe("1 entry ignored (key mismatch) · 1 entry unreadable (version mismatch)");
    expect(view.button.enabled).toBe(true);
  });

  // The pin is the owner's choice, so a machine that left the registry is not swapped for another.
  test("a pin on a machine the registry no longer lists stays a pin, naming nothing", () => {
    const studio = machine({ deviceId: "dev-2", name: "Mac Studio", connected: false });
    const view = deriveView(
      state({ relay: relay({ machines: [studio], registrySize: 1 }) }, { machine: "dev-1" }),
      NOW,
    );
    expect(view.machine).toBeNull();
    expect(view.machineAccountTile).toMatchObject({ value: "Unknown machine", sub: "any account", dot: "off" });
    expect(view.formStatus).toBe("The pinned machine isn't listed");
    expect(view.meta).toBe("0 online · 1 asleep · 0 sessions");
  });

  test("no footnote when every entry decrypts", () => {
    expect(deriveView(state(), NOW).ignoredNote).toBeNull();
  });

  test("a pin on a closed machine still queues; the status line and the picker say it waits until reopened", () => {
    const closed = machine({ exclaves: [exclave("default")], status: { at: 1, scan: 1, cl: NOW - 1_000 } });
    const view = deriveView(state({ relay: relay({ machines: [closed] }) }, { machine: "dev-1" }), NOW);
    expect(view.button.enabled).toBe(true);
    expect(view.formStatus).toBe("MacBook Pro is closed: this waits until it reopens");
    expect(view.machineAccountSheet.machines[1]?.sub).toBe("closed · 2 repos");
    expect(view.machineAccountSheet.machines[1]?.dot).toBe("closed");
    expect(view.machineAccountTile.dot).toBe("closed");

    const asleep = deriveView(
      state({ relay: relay({ machines: [{ ...closed, connected: false }] }) }, { machine: "dev-1" }),
      NOW,
    );
    expect(asleep.machineAccountSheet.machines[1]?.dot).toBe("off");
    expect(asleep.machineAccountTile.dot).toBe("off");
    expect(view.machineAccountSheet.machines[1]?.disabled).toBe(false);
  });

  test("a close is offered only to a machine that answers it under a verified drain-capable leader", () => {
    const target = machine({ capabilities: [CAPABILITIES.close] });
    const leading = (capabilities: string[]): RelayState =>
      relay({
        machines: [target, machine({ deviceId: "dev-2", name: "Lead", capabilities })],
        scheduler: { kind: "ready", deviceId: "dev-2", term: 1 },
      });
    expect(deriveCloseAvailability(leading([CAPABILITIES.drain]), target)).toBe(true);
    expect(deriveCloseAvailability(leading([]), target)).toBe(false);
    expect(deriveDrainAvailability(leading([CAPABILITIES.drain]))).toBe(false);
    expect(deriveDrainAvailability(leading([CAPABILITIES.drainPass]))).toBe(true);
    expect(deriveCloseAvailability(relay({ machines: [target] }), target)).toBe(false);
    const mute = machine({ capabilities: [] });
    expect(deriveCloseAvailability(leading([CAPABILITIES.drain]), mute)).toBe(false);
  });

  test("a soft close is offered only where the target and the verified leader both advertise softClose", () => {
    const soft = machine({ capabilities: [CAPABILITIES.close, CAPABILITIES.softClose] });
    const leading = (target: Machine, capabilities: string[], kind: "ready" | "unverified" = "ready"): RelayState =>
      relay({
        machines: [target, machine({ deviceId: "dev-2", name: "Lead", capabilities })],
        scheduler: { kind, deviceId: "dev-2", term: 1 },
      });
    expect(canSoftClose(leading(soft, [CAPABILITIES.drain, CAPABILITIES.softClose]), soft)).toBe(true);
    expect(canSoftClose(leading(soft, [CAPABILITIES.drain]), soft)).toBe(false);
    expect(canSoftClose(leading(soft, [CAPABILITIES.drain, CAPABILITIES.softClose], "unverified"), soft)).toBe(false);
    // softClose without drain: no close may be sent at all.
    expect(canSoftClose(leading(soft, [CAPABILITIES.softClose]), soft)).toBe(false);
    const hard = machine({ capabilities: [CAPABILITIES.close] });
    expect(canSoftClose(leading(hard, [CAPABILITIES.drain, CAPABILITIES.softClose]), hard)).toBe(false);
  });

  test("Drain now is offered only to a machine that advertises drainAsk, whatever else it advertises", () => {
    expect(canDrainNow(machine({ capabilities: [CAPABILITIES.close, CAPABILITIES.drainAsk] }))).toBe(true);
    expect(canDrainNow(machine({ capabilities: [CAPABILITIES.close, CAPABILITIES.drain] }))).toBe(false);
    expect(canDrainNow(machine({ capabilities: [] }))).toBe(false);
  });

  // The task waits for it, so an offline pin is a note, never a block.
  test("an offline pinned machine still queues, and the status line says the task waits for it", () => {
    const asleep = machine({ connected: false, lastSeen: NOW - 3 * 86_400_000, exclaves: [exclave("default")] });
    const view = deriveView(state({ relay: relay({ machines: [asleep] }) }, { machine: "dev-1" }), NOW);
    expect(view.banner).toBeNull();
    expect(view.button).toEqual({ label: "Queue on MacBook Pro", enabled: true, busy: false });
    expect(view.machineAccountTile.dot).toBe("off");
    expect(view.formStatus).toBe("MacBook Pro is offline — the task waits for it");
  });

  // The registry is the last one heard while the relay is down, so its green would be a stale claim.
  test("an unreachable relay rings every presence dot as the relay's own, but a settling re-dial does not", () => {
    const signedIn = machine({ exclaves: [exclave("default", "acct-1")] });
    const pinned = { machine: "dev-1", account: "acct-1" };
    const down = deriveView(state({ relay: relay({ status: "retrying", machines: [signedIn] }) }, pinned), NOW);
    expect(down.relayState).toBe("offline");
    const dots = (rows: readonly PickRow[]): Dot[] => rows.map((row) => row.dot);
    expect(down.machineAccountTile.dot).toBe("unreachable");
    expect(dots(down.machineAccountSheet.machines)).toEqual(["unreachable", "unreachable"]);
    expect(dots(down.machineAccountSheet.accounts)).toEqual(["unreachable", "unreachable"]);
    expect(deriveView(state({ relay: relay({ status: "retrying" }) }), NOW).machineAccountTile.dot).toBe("unreachable");
    // An account alone leads the tile, with its own dot.
    const accountOnly = { machine: null, account: "acct-1" };
    expect(
      deriveView(state({ relay: relay({ status: "retrying", machines: [signedIn] }) }, accountOnly), NOW)
        .machineAccountTile.dot,
    ).toBe("unreachable");

    const settling = deriveView(
      state({ relay: relay({ status: "retrying", settling: true, machines: [signedIn] }) }, pinned),
      NOW,
    );
    expect(settling.machineAccountTile.dot).toBe("ok");
    expect(dots(settling.machineAccountSheet.machines.slice(1))).toEqual(["ok"]);
    expect(dots(settling.machineAccountSheet.accounts.slice(1))).toEqual(["ok"]);
    expect(
      deriveView(
        state({ relay: relay({ status: "retrying", settling: true, machines: [signedIn] }) }, accountOnly),
        NOW,
      ).machineAccountTile.dot,
    ).toBe("ok");

    const open = deriveView(state({ relay: relay({ machines: [signedIn] }) }, pinned), NOW);
    expect(open.machineAccountTile.dot).toBe("ok");
    expect(dots(open.machineAccountSheet.accounts.slice(1))).toEqual(["ok"]);
  });

  test("queuing outranks the other labels", () => {
    const view = deriveView(state({ spawning: true }, { prompt: "hi" }), NOW);
    expect(view.button).toEqual({ label: "Queuing…", enabled: false, busy: true });
  });

  test("the label is Queue whatever the prompt, and names a pinned machine", () => {
    expect(deriveView(state(), NOW).button.label).toBe("Queue");
    expect(deriveView(state({}, { prompt: "port the pane" }), NOW).button.label).toBe("Queue");
    const pinned = machine({ exclaves: [exclave("default")] });
    expect(deriveView(state({ relay: relay({ machines: [pinned] }) }, { machine: "dev-1" }), NOW).button.label).toBe(
      "Queue on MacBook Pro",
    );
  });
});

describe("sessions", () => {
  test("totals across machines for the header", () => {
    const second = machine({ deviceId: "dev-2", name: "Mac Studio" });
    const view = deriveView(
      state({
        relay: relay({ machines: [machine(), second] }),
        sessions: { "dev-1": sessions(2), "dev-2": sessions(1) },
      }),
      NOW,
    );
    expect(view.meta).toBe("2 online · 0 asleep · 3 sessions");
  });

  // A machine whose fetch failed must not be counted as zero in the header total.
  test("marks the total as a floor when a connected machine hasn't answered", () => {
    const second = machine({ deviceId: "dev-2", name: "Mac Studio" });
    const view = deriveView(
      state({
        relay: relay({ machines: [machine(), second] }),
        sessions: { "dev-1": sessions(2), "dev-2": "unknown" },
      }),
      NOW,
    );
    expect(view.meta).toBe("2 online · 0 asleep · 2+ sessions");
  });

  test("offline machines never mark the total: their sessions are legitimately unknown", () => {
    const asleep = machine({ deviceId: "dev-2", name: "Mac Studio", connected: false });
    const view = deriveView(
      state({ relay: relay({ machines: [machine(), asleep] }), sessions: { "dev-1": sessions(2) } }),
      NOW,
    );
    expect(view.meta).toBe("1 online · 1 asleep · 2 sessions");
  });

  test("singularises the header total too", () => {
    const view = deriveView(state({ sessions: { "dev-1": sessions(1) } }), NOW);
    expect(view.meta).toBe("1 online · 0 asleep · 1 session");
  });
});

describe("repo scope", () => {
  const exclaveRepo = (name: string, origin: string, exclaveId: string) => ({
    name,
    path: `/r/${name}`,
    defaultBranch: "main",
    origin,
    exclave: exclaveId,
  });
  const mac = machine({
    deviceId: "mac",
    name: "Mac",
    exclaves: [exclave("work", "acct-work"), exclave("home", "acct-home")],
    repos: [exclaveRepo("api", "github.com/acme/api", "work"), exclaveRepo("blog", "github.com/me/blog", "home")],
  });
  const wsl = machine({
    deviceId: "wsl",
    name: "WSL",
    exclaves: [exclave("default", "acct-work")],
    repos: [
      exclaveRepo("api-1", "github.com/acme/api", "default"),
      exclaveRepo("tool", "github.com/acme/tool", "default"),
    ],
  });
  const legacy = machine({
    deviceId: "old",
    name: "Old",
    repos: [{ name: "x", path: "/r/x", defaultBranch: "main", origin: "github.com/acme/x" }],
  });
  const machines = [mac, wsl, legacy];
  const origins = (repos: readonly { origin: string }[]): string[] => repos.map((r) => r.origin);

  test("unpinned, every origin some machine clones appears once, labelled without the host", () => {
    const repos = scopedRepos(machines, { machine: null, account: null });
    expect(repos.map((r) => r.label)).toEqual(["acme/api", "acme/tool", "acme/x", "me/blog"]);
  });

  test("a machine pin narrows to that machine's clones", () => {
    expect(origins(scopedRepos(machines, { machine: "wsl", account: null }))).toEqual([
      "github.com/acme/api",
      "github.com/acme/tool",
    ]);
  });

  test("an account pin narrows to the clones in its exclaves, strictly: a daemon with no exclaves is in no account", () => {
    expect(origins(scopedRepos(machines, { machine: null, account: "acct-work" }))).toEqual([
      "github.com/acme/api",
      "github.com/acme/tool",
    ]);
    expect(origins(scopedRepos([legacy], { machine: null, account: "acct-work" }))).toEqual([]);
  });

  test("both pins intersect", () => {
    expect(origins(scopedRepos(machines, { machine: "mac", account: "acct-home" }))).toEqual(["github.com/me/blog"]);
    expect(scopedRepos(machines, { machine: "wsl", account: "acct-home" })).toEqual([]);
  });

  test("repoRows puts the starred-at-open first, each half in label order, and a later star flags without moving", () => {
    const repos = scopedRepos(machines, { machine: null, account: null });
    const first = ["github.com/me/blog", "github.com/acme/tool"];
    const rows = repoRows(repos, first, first, "github.com/acme/api");
    expect(rows.map((r) => r.label)).toEqual(["acme/tool", "me/blog", "acme/api", "acme/x"]);
    expect(rows.map((r) => r.starred)).toEqual([true, true, false, false]);
    expect(rows.map((r) => r.selected)).toEqual([false, false, true, false]);

    const later = repoRows(repos, first, [...first, "github.com/acme/x"], null);
    expect(later.map((r) => r.label)).toEqual(["acme/tool", "me/blog", "acme/api", "acme/x"]);
    expect(later.at(-1)?.starred).toBe(true);
  });

  test("repoRows ignores a first origin not in scope, keeps order through a filter, and drops a sub that repeats the label", () => {
    const repos = scopedRepos(machines, { machine: "wsl", account: null });
    const rows = repoRows(repos, ["github.com/me/blog", "github.com/acme/tool"], [], null);
    expect(rows.map((r) => r.origin)).toEqual(["github.com/acme/tool", "github.com/acme/api"]);
    expect(rows.filter((r) => matchesFilter("acme", [r.label, r.origin])).map((r) => r.origin)).toEqual([
      "github.com/acme/tool",
      "github.com/acme/api",
    ]);
    const bare = repoRows([{ origin: "x", label: "x" }], [], [], null);
    expect(bare[0]?.sub).toBeNull();
    expect(rows[0]?.sub).toBe("github.com/acme/tool");
  });

  test("deriveView shows no stars and no note while the relay offers none, and the note when the record is unreadable", () => {
    const base = state({ relay: relay({ machines }) });
    const off = deriveView({ ...base, stars: { offered: false, repos: ["x"], unreadable: true, notice: null } }, NOW);
    expect(off.stars).toEqual({ offered: false, repos: [], notice: null, note: null });
    const bad = deriveView({ ...base, stars: { offered: true, repos: [], unreadable: true, notice: null } }, NOW);
    expect(bad.stars.note).toContain("can't be read here");
    const good = deriveView({ ...base, stars: { offered: true, repos: ["x"], unreadable: false, notice: "n" } }, NOW);
    expect(good.stars).toEqual({ offered: true, repos: ["x"], notice: "n", note: null });
  });

  test("resolveRepo keeps the remembered origin while it is in scope, else the first", () => {
    const repos = scopedRepos(machines, { machine: "wsl", account: null });
    expect(resolveRepo(repos, { ...DEFAULT_FORM, repo: "github.com/acme/tool" })?.origin).toBe("github.com/acme/tool");
    expect(resolveRepo(repos, { ...DEFAULT_FORM, repo: "github.com/me/blog" })?.origin).toBe("github.com/acme/api");
    expect(resolveRepo([], DEFAULT_FORM)).toBeNull();
  });

  test("the repo tile follows the pins, and the preview is asked only with both on auto", () => {
    const auto = deriveView(state({ relay: relay({ machines }) }), NOW);
    expect(auto.previewShown).toBe(true);
    const pinned = deriveView(state({ relay: relay({ machines }) }, { machine: "mac", account: "acct-home" }), NOW);
    expect(pinned.repoTile.value).toBe("me/blog");
    expect(pinned.previewShown).toBe(false);
    expect(previewAsked({ machine: "mac", account: null }, null)).toBe(false);
    expect(previewAsked({ machine: null, account: "acct-home" }, null)).toBe(false);
    expect(previewAsked({ machine: null, account: null }, null)).toBe(true);
  });
});

describe("worktree hint", () => {
  test("switches with the toggle", () => {
    expect(deriveView(state({}, { worktree: true }), NOW).worktreeHint).toBe(
      "Branches off the default branch on origin",
    );
    expect(deriveView(state({}, { worktree: false }), NOW).worktreeHint).toBe("Runs in the repo as it stands");
  });
});

describe("tile tags", () => {
  test("the repository tile says worktree while it is on, the after tile says on report", () => {
    expect(deriveView(state({}, { worktree: true }), NOW).repoTile.tag).toBe("worktree");
    expect(deriveView(state({}, { worktree: false }), NOW).repoTile.tag).toBeNull();
    expect(deriveView(state({}, { until: "reported" }), NOW).afterTile.tag).toBe("on report");
    expect(deriveView(state({}, { until: "merged" }), NOW).afterTile.tag).toBeNull();
    expect(deriveView(state(), NOW).modelEffortTile.tag).toBeNull();
  });
});

describe("the pickers", () => {
  test("the autonomy tile names the level the next task runs at", () => {
    expect(deriveView(state(), 0).autonomyTile).toEqual({
      label: "AUTONOMY",
      value: "Checkpoint",
      mono: false,
      dot: null,
      tag: null,
    });
    expect(deriveView(state({ autonomy: "steer" }), 0).autonomyTile.value).toBe("Plan");
    expect(deriveView(state({ autonomy: "auto" }), 0).autonomyTile.value).toBe("Auto");
  });

  const leader = (machines: Machine[], capabilities: string[] = [CAPABILITIES.pinAccount]): RelayState =>
    relay({
      machines: machines.map((m, i) => (i === 0 ? { ...m, capabilities } : m)),
      scheduler: { kind: "ready", deviceId: machines[0]?.deviceId ?? "", term: 4 },
    });
  const mac = machine({
    deviceId: "mac",
    name: "Mac",
    exclaves: [exclave("work", "acct-work")],
    repos: [
      { name: "a", path: "/r/a", defaultBranch: "main", origin: "github.com/acme/a", exclave: "work" },
      { name: "b", path: "/r/b", defaultBranch: "main", origin: "github.com/acme/b", exclave: "work" },
    ],
  });
  const wsl = machine({ deviceId: "wsl", name: "WSL", exclaves: [exclave("home", "acct-home")] });
  const bare = machine({ deviceId: "bare", name: "Bare" });

  test("with no verified leader it still queues, and the note says the task waits for one", () => {
    const cases = [
      [{ kind: "none" }, "No scheduler is leading right now — it waits in the queue until one does"],
      [
        { kind: "unverified", deviceId: "squat", term: 3 },
        "Leader unverified — it hasn't shown it holds this key. It waits in the queue until one does",
      ],
    ] as const;
    for (const [scheduler, note] of cases) {
      const view = deriveView(state({ relay: relay({ machines: [machine()], scheduler }) }), NOW);
      expect(view.autoAvailability).toEqual({ available: true, reason: null, note });
      expect(view.formStatus).toBe(note);
      expect(view.button).toEqual({ label: "Queue", enabled: true, busy: false });
      expect(view.machineAccountTile).toMatchObject({
        label: "MACHINE · ACCOUNT",
        value: "Auto",
        sub: "any account",
        dot: "auto",
      });
    }
  });

  test("greyed with the reason only while the relay socket is not open", () => {
    const down = deriveView(state({ relay: { ...leader([mac]), status: "retrying" } }), NOW);
    expect(down.autoAvailability).toEqual({ available: false, reason: "Not connected to the relay", note: null });
    expect(down.machineAccountTile).toMatchObject({ dot: "unreachable" });
    expect(down.autoDot).toBe("unreachable");
    expect(down.formStatus).toBe("Not connected — a task you queue waits on this phone");
  });

  test("a machine pin names the machine on the button and in the status line", () => {
    const view = deriveView(state({ relay: leader([mac, wsl]) }, { machine: "wsl" }), NOW);
    expect(view.machineAccountTile).toMatchObject({ value: "WSL", sub: "any account", dot: "ok" });
    expect(view.button).toEqual({ label: "Queue on WSL", enabled: true, busy: false });
    expect(view.formStatus).toBe("Pinned to WSL");
  });

  test("an account pin shows the account by its alias, else its email", () => {
    const aliased = deriveView(
      state(
        {
          relay: leader([mac]),
          accounts: { aliases: { "acct-work": "Work" }, nameable: true, saving: null, renaming: null, notice: null },
        },
        {
          account: "acct-work",
        },
      ),
      NOW,
    );
    expect(aliased.machineAccountTile).toMatchObject({ value: "Work", sub: "any machine", dot: "ok" });
    const plain = deriveView(state({ relay: leader([mac]) }, { account: "acct-work" }), NOW);
    expect(plain.machineAccountTile.value).toBe("work@acme.dev");
    // A machine pin leads the tile, and the account is its other half.
    const both = deriveView(state({ relay: leader([mac]) }, { machine: "mac", account: "acct-work" }), NOW);
    expect(both.machineAccountTile).toMatchObject({ value: "Mac", sub: "work@acme.dev" });
    expect(plain.button).toEqual({ label: "Queue", enabled: true, busy: false });
  });

  test("with both pinned the tile shows the pair, ignores a fresh preview, and flags an account signed in nowhere", () => {
    const repo = "github.com/acme/a";
    const decision: Decision = {
      at: NOW,
      chosen: { deviceId: "mac", exclave: "work", clone: "/r/a" },
      candidates: [{ deviceId: "mac", machine: "Mac", exclave: "work", rejected: [] }],
    };
    const fresh = { kind: "ok", repo, decision } satisfies PreviewState;
    const pinned = deriveView(
      state({ relay: leader([mac, wsl]), preview: fresh }, { machine: "mac", account: "acct-work" }),
      NOW,
    );
    expect(pinned.machineAccountTile).toMatchObject({ value: "Mac", sub: "work@acme.dev", dot: "ok" });
    const nowhere = deriveView(state({ relay: leader([mac]) }, { machine: "mac", account: "acct-gone" }), NOW);
    expect(nowhere.machineAccountTile).toMatchObject({ value: "Mac" });
    expect(nowhere.machineAccountTile.sub).toEndWith("signed in nowhere");
    expect(nowhere.machineAccountTile.dot).toBe("ok");
  });

  test("an account no machine reports signed in blocks the button, and says so on the tile", () => {
    const view = deriveView(state({ relay: leader([mac]) }, { account: "acct-gone" }), NOW);
    expect(view.machineAccountTile.value).toEndWith("signed in nowhere");
    expect(view.machineAccountTile.dot).toBe("off");
    expect(view.button).toEqual({ label: "Account not signed in", enabled: false, busy: false });
    expect(view.formStatus).toEndWith("isn't signed in on any machine");
  });

  test("the account gate: an unsupported leader and no leader are refused in their own words", () => {
    const unsupported = deriveView(state({ relay: leader([mac], []) }, { account: "acct-work" }), NOW);
    expect(unsupported.button).toEqual({ label: "Can't pin an account", enabled: false, busy: false });
    expect(unsupported.formStatus).toContain("update seanced");
    const noLeader = deriveView(state({ relay: relay({ machines: [mac] }) }, { account: "acct-work" }), NOW);
    expect(noLeader.button).toEqual({ label: "Can't pin an account", enabled: false, busy: false });
    expect(noLeader.formStatus).toContain("No verified scheduler is leading");
    // A machine pin alone needs no gate.
    expect(deriveView(state({ relay: relay({ machines: [mac] }) }, { machine: "mac" }), NOW).button.enabled).toBe(true);
  });

  // A machine pick resets such an account; a persisted pair the registry changed under had no pick to.
  test("a persisted account the pinned machine lacks is refused", () => {
    const aliases = {};
    const form = { ...DEFAULT_FORM, machine: "wsl", account: "acct-work" };
    expect(derivePinProblem(leader([mac, wsl]), form, aliases)).toMatchObject({ label: "Account not on that machine" });
    const view = deriveView(state({ relay: leader([mac, wsl]) }, form), NOW);
    expect(view.button).toEqual({ label: "Account not on that machine", enabled: false, busy: false });
    expect(view.machine?.deviceId).toBe("wsl");
    expect(view.account).toBe("acct-work");
  });

  test("a machine that reports no exclaves can't be pinned", () => {
    const view = deriveView(state({ relay: leader([mac, bare]) }, { machine: "bare" }), NOW);
    expect(view.button).toEqual({ label: "Machine needs an update", enabled: false, busy: false });
  });

  test("with no clone carrying an origin there is nothing to run", () => {
    const noOrigins = machine({ repos: [{ name: "x", path: "/r/x", defaultBranch: "main" }] });
    const view = deriveView(state({ relay: relay({ machines: [noOrigins] }) }), NOW);
    expect(view.repos).toEqual([]);
    expect(view.button).toEqual({ label: "No repo to run", enabled: false, busy: false });
  });

  const machineRows = (view: ViewModel): Record<string, PickRow> =>
    Object.fromEntries(view.machineAccountSheet.machines.map((row) => [row.label, row]));
  const accountRows = (view: ViewModel): readonly PickRow[] => view.machineAccountSheet.accounts.slice(1);

  // The machine leads: a pick resets an account it lacks (`pinsAfterMachinePick`), so the account pin disables none.
  test("the Machine list starts with Auto and disables only a machine with no exclaves", () => {
    const view = deriveView(state({ relay: leader([mac, wsl, bare]) }, { account: "acct-work", machine: "mac" }), NOW);
    expect(view.machineAccountSheet.machines.map((row) => row.label)).toEqual(["Auto", "Bare", "Mac", "WSL"]);
    const rows = machineRows(view);
    expect(rows["Auto"]).toMatchObject({ id: null, selected: false, disabled: false, sub: "scheduler picks" });
    expect(rows["Mac"]).toMatchObject({ id: "mac", disabled: false, selected: true, sub: "online · 2 repos" });
    expect(rows["WSL"]).toMatchObject({ disabled: false, selected: false, sub: "online · 2 repos" });
    expect(rows["Bare"]).toMatchObject({ disabled: true, sub: "needs an update" });
  });

  test("Auto is disabled while the relay is not open, and says when a task would wait for a leader", () => {
    const down = deriveView(state({ relay: { ...leader([mac]), status: "retrying" } }), NOW);
    expect(down.machineAccountSheet.machines[0]).toMatchObject({ disabled: true, sub: "not connected" });
    expect(down.machineAccountSheet.accounts[0]).toMatchObject({ disabled: true, sub: "not connected" });
    const leaderless = deriveView(state({ relay: relay({ machines: [mac] }) }), NOW);
    expect(leaderless.machineAccountSheet.machines[0]).toMatchObject({ selected: true, sub: "waits for a leader" });
  });

  test("the Machine list says how many repos an online machine has, and when an offline one was last heard", () => {
    const asleep = machine({ ...wsl, connected: false, lastSeen: NOW - 2 * 86_400_000 });
    const rows = machineRows(deriveView(state({ relay: leader([mac, asleep]) }), NOW));
    expect(rows["Mac"]).toMatchObject({ sub: "online · 2 repos", forgettable: false });
    expect(rows["WSL"]).toMatchObject({ sub: "offline · 2d ago", forgettable: true });

    // Its last status beat is newer than the register's lastSeen: the beat says when it slept.
    const beat = { at: (NOW - 5 * 60_000) / 1000, scan: 1, cpu: 1, mem: 1 };
    const slept = machine({ ...wsl, connected: false, lastSeen: NOW - 2 * 86_400_000, status: beat });
    expect(machineRows(deriveView(state({ relay: leader([mac, slept]) }), NOW))["WSL"]?.sub).toBe("offline · 5m ago");
  });

  test("a rescan marks the rows it asked, and the Repo sheet's button and failure line", () => {
    const asleep = machine({ ...wsl, connected: false });
    const idle = deriveView(state({ relay: leader([mac, asleep, bare]) }), NOW);
    expect(idle.repoRescan).toEqual({ disabled: false, scanning: false, failure: null });

    const scanning = deriveView(
      state({ relay: leader([mac, asleep, bare]), rescan: { kind: "scanning", deviceIds: ["mac"] } }),
      NOW,
    );
    const rows = machineRows(scanning);
    expect(rows["Mac"]?.sub).toBe("scanning…");
    expect(rows["Bare"]?.sub).not.toBe("scanning…");
    expect(scanning.repoRescan).toEqual({ disabled: true, scanning: true, failure: null });

    const failed = deriveView(
      state({ relay: leader([mac, asleep, bare]), rescan: { kind: "failed", deviceIds: ["bare"] } }),
      NOW,
    );
    const failedRows = machineRows(failed);
    // Its exclaves are missing too, and that is what stops a pick: it outranks the rescan.
    expect(failedRows["Bare"]?.sub).toBe("needs an update");
    expect(failedRows["Mac"]?.sub).toBe("online · 2 repos");
    const failedMac = deriveView(
      state({ relay: leader([mac, asleep, bare]), rescan: { kind: "failed", deviceIds: ["mac"] } }),
      NOW,
    );
    expect(machineRows(failedMac)["Mac"]?.sub).toBe("couldn't rescan");
    expect(failed.repoRescan).toEqual({
      disabled: false,
      scanning: false,
      failure: "Couldn't rescan Bare — showing the last known list.",
    });

    // Nothing connected can answer, so the button is off.
    expect(deriveView(state({ relay: leader([asleep]) }), NOW).repoRescan.disabled).toBe(true);
  });

  test("an Account row's dot is green while a machine signed in to it is connected, grey when all are asleep", () => {
    const asleep = machine({ ...wsl, connected: false });
    const view = deriveView(state({ relay: leader([mac, asleep]) }), NOW);
    expect(accountRows(view).map((row) => [row.id, row.dot])).toEqual([
      ["acct-work", "ok"],
      ["acct-home", "off"],
    ]);
  });

  test("the Account list starts with Auto, then accounts some exclave reports, disabling those the machine lacks", () => {
    const view = deriveView(state({ relay: leader([mac, wsl]) }, { machine: "mac" }), NOW);
    expect(view.machineAccountSheet.accounts[0]).toMatchObject({ id: null, label: "Auto", selected: true });
    expect(accountRows(view).map((row) => [row.id, row.disabled, row.sub])).toEqual([
      ["acct-work", false, "on Mac"],
      ["acct-home", true, "not on Mac"],
    ]);
    const open = deriveView(state({ relay: leader([mac, wsl]) }, { account: "acct-home" }), NOW);
    expect(accountRows(open).find((row) => row.id === "acct-home")).toMatchObject({ selected: true, sub: "on WSL" });
    expect(open.machineAccountSheet.accounts[0]?.selected).toBe(false);
  });

  test("a machine pick keeps an account signed in there, and resets one that isn't to Auto", () => {
    const machines = [mac, wsl];
    const pinned = { machine: null, account: "acct-work" };
    expect(pinsAfterMachinePick(machines, pinned, "mac")).toEqual({ machine: "mac", account: "acct-work" });
    expect(pinsAfterMachinePick(machines, pinned, "wsl")).toEqual({ machine: "wsl", account: null });
    expect(pinsAfterMachinePick(machines, { machine: "wsl", account: null }, null)).toEqual({
      machine: null,
      account: null,
    });
    // Auto, or a machine the registry no longer lists, says nothing about the account.
    expect(pinsAfterMachinePick(machines, pinned, null)).toEqual({ machine: null, account: "acct-work" });
    expect(pinsAfterMachinePick(machines, pinned, "gone")).toEqual({ machine: "gone", account: "acct-work" });
  });

  test("the Account sheet lists accounts in the Fleet screen's card order, not by name", () => {
    const zed = machine({ deviceId: "zed", name: "Zed", exclaves: [exclave("z", "acct-z"), exclave("a", "acct-a")] });
    const fleet = leader([zed, mac, wsl]);
    const aliases = {
      "acct-z": "Claude One",
      "acct-a": "Claude Three",
      "acct-work": "Claude Four",
      "acct-home": "Claude Two",
    };
    const view = deriveView(state({ relay: fleet, accounts: { ...state().accounts, aliases } }), NOW);
    const cards = deriveFleet(fleet.machines, NOW, fleet.scheduler, aliases).accounts;
    expect(accountRows(view).map((row) => row.id)).toEqual(cards.map((c) => c.accountId));
    expect(accountRows(view).map((row) => row.label)).toEqual([
      "Claude One",
      "Claude Three",
      "Claude Four",
      "Claude Two",
    ]);
  });

  test("with both on Auto, a fresh preview names where the task would start now, from the state the menu reads", () => {
    const repo = "github.com/acme/a";
    const decision: Decision = {
      at: NOW,
      chosen: { deviceId: "mac", exclave: "work", clone: "/r/a" },
      candidates: [{ deviceId: "mac", machine: "Mac", exclave: "work", rejected: [] }],
    };
    const fleet = leader([mac, wsl]);
    const tile = (preview: PreviewState | null, form: Partial<PersistedForm> = {}): PairTile =>
      deriveView(state({ relay: fleet, preview }, form), NOW).machineAccountTile;
    expect(tile({ kind: "ok", repo, decision })).toMatchObject({ value: "Auto", sub: "now on Mac · work@acme.dev" });
    // An alias names the account as everywhere else.
    const aliased = deriveView(
      state({
        relay: fleet,
        preview: { kind: "ok", repo, decision },
        accounts: { ...state().accounts, aliases: { "acct-work": "Work" } },
      }),
      NOW,
    );
    expect(aliased.machineAccountTile.sub).toBe("now on Mac · Work");
    // Not fresh: still asking, failed, chose nothing, or asked about another repo.
    expect(tile({ kind: "loading", repo, previous: decision }).sub).toBe("any account");
    expect(tile({ kind: "failed", repo, message: "no leader" }).sub).toBe("any account");
    expect(tile({ kind: "ok", repo, decision: { ...decision, chosen: null } }).sub).toBe("any account");
    expect(tile({ kind: "ok", repo: "github.com/acme/elsewhere", decision }).sub).toBe("any account");
    // A deferred form asks for no preview, so an old answer says nothing about now.
    expect(
      deriveView(
        state({ relay: fleet, preview: { kind: "ok", repo, decision }, notBefore: { kind: "in", ms: 3_600_000 } }),
        NOW,
      ).machineAccountTile.sub,
    ).toBe("any account");
  });

  test("a Codex form's preview names the machine's Codex login, not the exclave's account", () => {
    const repo = "github.com/acme/a";
    const login = { agent: "codex", accountId: "codex:a:u", email: "gpt@acme.dev", authOk: true } as const;
    const codexMac = { ...mac, logins: [login] };
    const decision: Decision = {
      at: NOW,
      chosen: { deviceId: "mac", exclave: "work", clone: "/r/a" },
      candidates: [{ deviceId: "mac", machine: "Mac", exclave: "work", rejected: [] }],
    };
    const view = deriveView(
      state(
        { relay: leader([codexMac]), preview: { kind: "ok", repo, decision } },
        { agent: "codex", model: "gpt-6.2-sol" },
      ),
      NOW,
    );
    expect(view.machineAccountTile.sub).toBe("now on Mac · gpt@acme.dev");
  });
});

describe("the Model · Effort pair", () => {
  test("the tile shows the model, the effort under it, and tags a non-Claude agent", () => {
    expect(deriveView(state({}, { model: "opus", effort: "high" }), NOW).modelEffortTile).toEqual({
      label: "MODEL · EFFORT",
      value: "Opus",
      sub: "High",
      mono: false,
      dot: null,
      tag: null,
    });
    const codex = deriveView(state({}, { agent: "codex", model: "gpt-6.2-sol", effort: "xhigh" }), NOW);
    expect(codex.modelEffortTile).toMatchObject({ value: "Sol", sub: "Extra", tag: "Codex" });
  });

  test("the sheet groups models by agent, a cell per offered effort, and marks only the form's own cell", () => {
    const groups = deriveModelEffortSheet({ agent: "claude", model: "sonnet", effort: "medium" });
    expect(groups.map((group) => [group.agent, group.label])).toEqual([
      ["claude", "Claude"],
      ["codex", "Codex"],
    ]);
    for (const group of groups) {
      for (const row of group.rows) {
        expect(row.efforts.map((cell) => cell.effort)).toEqual([...OFFERED_EFFORTS_BY_AGENT[group.agent]]);
      }
    }
    const marked = groups.flatMap((group) =>
      group.rows.flatMap((row) => row.efforts.filter((cell) => cell.selected).map((cell) => [row.label, cell.label])),
    );
    expect(marked).toEqual([["Sonnet", "Medium"]]);
    expect(groups.flatMap((group) => group.rows.filter((row) => row.selected).map((row) => row.label))).toEqual([
      "Sonnet",
    ]);
    // No effort the picker never offers (`max`) has a cell, so a form carrying one marks none.
    const max = deriveModelEffortSheet({ agent: "claude", model: "opus", effort: "max" });
    expect(max.flatMap((group) => group.rows.flatMap((row) => row.efforts)).some((cell) => cell.selected)).toBe(false);
  });

  test("a model pick keeps the effort where its agent offers it, else takes the default", () => {
    expect(effortForPick({ agent: "codex", model: "gpt-6.2-sol" }, "low")).toBe("low");
    expect(effortForPick({ agent: "claude", model: "opus" }, "max")).toBe(DEFAULT_FORM.effort);
  });
});

describe("failedBody", () => {
  test("words a scheduler code by taskFailureText, and leaves any other to the spawn-refusal line", () => {
    expect(failedBody("queue_expired")).toContain("30 days");
    expect(failedBody("queue_expired")).toEndWith("Nothing is running.");
    expect(failedBody("continue_expired")).toContain("may be continued again");
    expect(failedBody("repo_not_found")).toBe("The machine refused the spawn. Nothing is running.");
    expect(failedBody(undefined)).toBe("The machine refused the spawn. Nothing is running.");
    expect(failedBody("dispatch_unconfirmed")).toContain("will not start it again");
    // It did run: "Nothing is running." would be false.
    expect(failedBody("lost_expired")).toContain("may still be running");
    expect(failedBody("lost_expired")).not.toEndWith("Nothing is running.");
    expect(failedBody("merge_expired")).toContain("No merge of its pull request was seen");
    // The task is failed and terminal (a failed task can't be marked done), so the advice is to resubmit what waited on it.
    expect(failedBody("merge_expired")).toContain("submit the tasks that waited on it again");
    expect(failedBody("merge_expired")).not.toContain("by hand");
    expect(failedBody("session_closed")).toStartWith(
      "Its session was gone before it exited (its window was closed, or its machine or tmux server stopped) and it reported",
    );
    expect(failedBody("session_closed")).toContain("Tasks waiting on it failed with it.");
    expect(failedBody("session_closed")).toEndWith("stops where its window was closed.");
    // It ran and ended: its dependents are the news, and "Nothing is running." would say less.
    expect(failedBody("session_failed")).toContain("exited with an error");
    expect(failedBody("session_failed")).toContain("Tasks waiting on it failed with it.");
    // With its exit status (`failure.exit`), it says how the session ended.
    expect(failedBody("session_failed", 137)).toStartWith(
      "Its session was killed (SIGKILL), possibly out of memory, and reported no pull request.",
    );
    expect(failedBody("session_failed", 139)).toStartWith("Its session ended on SIGSEGV (status 139) and reported");
    // A killed process writes nothing at the end; a plain exit's transcript says why.
    expect(failedBody("session_failed", 137)).toEndWith("Its transcript on that machine stops where it ended.");
    expect(failedBody("session_failed", 2)).toEndWith("Its transcript on that machine says why.");
    expect(failedBody("session_failed")).toEndWith("Its transcript on that machine says why.");
    expect(failedBody("session_failed", 1, "reported")).toStartWith(
      "Its session exited with status 1 and did not report done.",
    );
    expect(failedBody("session_failed", 2)).toStartWith("Its session exited with status 2 and reported");
    expect(failedBody("session_failed", 137)).toContain("Tasks waiting on it failed with it.");
    expect(failedBody("repo_not_found", 137)).toBe("The machine refused the spawn. Nothing is running.");
    // A refused continue is not "a refused spawn": it names what was missing and says nothing started.
    expect(failedBody("not_continuable")).toStartWith("The machine couldn't continue the earlier session");
    expect(failedBody("not_continuable")).toEndWith("Nothing new was started.");
    expect(failedBody("not_continuable")).toContain("locked");
    // The daemon's own reason says which cause it was.
    expect(
      failedBody("not_continuable", undefined, undefined, undefined, "its worktree is locked (on a usb disk)"),
    ).toBe(
      "The machine couldn't continue the earlier session: its worktree is locked (on a usb disk). Nothing new was started.",
    );
    // With the machine's OOM verdict (`failure.oomKill`), the SIGKILL is worded by it, either way.
    expect(failedBody("session_failed", 137, undefined, true)).toBe(
      "Its session was killed (SIGKILL), out of memory (the kernel's OOM killer fired as it died), and reported no pull request. Tasks waiting on it failed with it. Its transcript on that machine stops where it ended.",
    );
    expect(failedBody("session_failed", 137, undefined, false)).toStartWith(
      "Its session was killed (SIGKILL), not by the kernel's OOM killer, and reported no pull request.",
    );
  });
});

describe("deriveReportedAvailability", () => {
  const capable = machine({ capabilities: [CAPABILITIES.reportedDone] });
  const leading = { kind: "ready", deviceId: "dev-1", term: 1 } as const;

  test("true only for a verified leader whose own entry advertises it", () => {
    expect(deriveReportedAvailability(relay({ machines: [capable], scheduler: leading }))).toBe(true);
    expect(deriveReportedAvailability(relay({ machines: [machine()], scheduler: leading }))).toBe(false);
    expect(
      deriveReportedAvailability(relay({ machines: [machine({ capabilities: ["taskId"] })], scheduler: leading })),
    ).toBe(false);
  });

  test("another machine advertising it does not count, nor does no leader, an unverified one, or a retrying socket", () => {
    const other = machine({ deviceId: "dev-2", capabilities: [CAPABILITIES.reportedDone] });
    expect(deriveReportedAvailability(relay({ machines: [machine(), other], scheduler: leading }))).toBe(false);
    expect(deriveReportedAvailability(relay({ machines: [capable] }))).toBe(false);
    expect(
      deriveReportedAvailability(
        relay({ machines: [capable], scheduler: { kind: "unverified", deviceId: "dev-1", term: 1 } }),
      ),
    ).toBe(false);
    expect(deriveReportedAvailability(relay({ machines: [capable], scheduler: leading, status: "retrying" }))).toBe(
      false,
    );
  });

  test("the footer hint follows the setting and whether the leader takes it", () => {
    const merges = "Settles when its PR merges or its session ends";
    const alone =
      "A merge alone won't settle it. The session is told to report when it is finished; it needs the seance MCP server";
    const refused = "The scheduler's leader doesn't take this yet — update seanced on its machine";
    const hint = (r: RelayState, until: "merged" | "reported"): string =>
      deriveView(state({ relay: r }, { until }), NOW).reportedHint;
    const offered = relay({ machines: [capable], scheduler: leading });
    const notOffered = relay({ machines: [machine()], scheduler: leading });
    expect(hint(offered, "merged")).toBe(merges);
    expect(hint(offered, "reported")).toBe(alone);
    expect(hint(notOffered, "merged")).toBe(refused);
    expect(hint(notOffered, "reported")).toBe(alone);
  });

  test("the After tile says what is set", () => {
    const view = deriveView(state({}, { after: [{ task: "t-1", after: "merged" }] }), NOW);
    expect(view.afterTile).toMatchObject({ label: "AFTER", value: "1 task · merged" });
    const bare = deriveView(state(), NOW);
    expect(bare.afterTile.value).toBe("None");
  });
});

describe("the Start now chevron", () => {
  const leading = { kind: "ready", deviceId: "dev-1", term: 1 } as const;

  test("shows only while the verified leader advertises run-now", () => {
    const capable = machine({ capabilities: [CAPABILITIES.runNow] });
    expect(deriveView(state({ relay: relay({ machines: [capable], scheduler: leading }) }), NOW).startNow).toBe(true);
    expect(deriveView(state({ relay: relay({ machines: [machine()], scheduler: leading }) }), NOW).startNow).toBe(
      false,
    );
    const unverified = { kind: "unverified", deviceId: "dev-1", term: 1 } as const;
    expect(deriveView(state({ relay: relay({ machines: [capable], scheduler: unverified }) }), NOW).startNow).toBe(
      false,
    );
  });

  test("holds the placement preview, leaving the card under the tiles to a leader without run-now", () => {
    const capable = machine({ capabilities: [CAPABILITIES.runNow] });
    const split = deriveView(state({ relay: relay({ machines: [capable], scheduler: leading }) }), NOW);
    expect(split).toMatchObject({ startNow: true, previewShown: true, previewCard: false });
    const plain = deriveView(state({ relay: relay({ machines: [machine()], scheduler: leading }) }), NOW);
    expect(plain).toMatchObject({ startNow: false, previewShown: true, previewCard: true });
    const pinned = state({ relay: relay({ machines: [machine()], scheduler: leading }) }, { machine: "dev-1" });
    expect(deriveView(pinned, NOW)).toMatchObject({ previewShown: false, previewCard: false });
  });
});

describe("the not-before choice on the form", () => {
  test("hides the split, shows the resolved time on its tile, and asks no preview", () => {
    const plain = deriveView(state(), NOW);
    expect(plain.notBeforeTile.value).toBe("Now");
    const chosen = deriveView(state({ notBefore: { kind: "in", ms: 3_600_000 } }), NOW);
    expect(chosen.notBeforeTile.value).not.toBe("Now");
    expect(chosen.startNow).toBe(false);
    expect(chosen.previewShown).toBe(false);
    expect(chosen.previewCard).toBe(false);
    expect(previewAsked(DEFAULT_FORM, null)).toBe(true);
    expect(previewAsked(DEFAULT_FORM, { kind: "in", ms: 1 })).toBe(false);
  });
});

describe("the Repeat control", () => {
  const leading = { kind: "ready", deviceId: "dev-1", term: 1 } as const;
  const repeating = (capabilities: string[] = [CAPABILITIES.repeat], overrides: Partial<RelayState> = {}): RelayState =>
    relay({ machines: [machine({ capabilities })], scheduler: leading, ...overrides });
  const both = [CAPABILITIES.repeat, CAPABILITIES.runNow];
  const daily = { ...REPEAT_DRAFT, kind: "daily", at: "09:00" } as const;
  const file: PickedFile = {
    key: "k",
    file: null,
    name: "a.png",
    type: "image/png",
    size: 1,
    upload: { kind: "waiting" },
  };

  test("is offered only while the verified leader advertises repeat, and reads Off until set", () => {
    expect(deriveView(state({ relay: repeating() }), NOW).repeatTile).toMatchObject({ value: "Off", dot: null });
    expect(deriveView(state({ relay: repeating([]) }), NOW).repeatTile).toBeNull();
    const unverified = { kind: "unverified", deviceId: "dev-1", term: 1 } as const;
    const tile = deriveView(state({ relay: repeating([CAPABILITIES.repeat], { scheduler: unverified }) }), NOW);
    expect(tile.repeatTile).toBeNull();
  });

  test("names the schedule and its next three runs; a daily one hides Start now, hours keep it", () => {
    const view = deriveView(state({ relay: repeating(both), repeat: daily }), NOW);
    expect(view.repeatTile).toMatchObject({ value: "Daily at 09:00", dot: null });
    expect(view.repeat.runs?.split(" · ")).toHaveLength(3);
    expect(view.repeat.problem).toBeNull();
    expect(view.button).toMatchObject({ enabled: true });
    expect(view.startNow).toBe(false);
    const hours = { ...REPEAT_DRAFT, kind: "hours", every: "4" } as const;
    const atOnce = deriveView(state({ relay: repeating(both), repeat: hours }), NOW);
    expect(atOnce.repeat.runs).toMatch(/^Next: now · /u);
    expect(atOnce.startNow).toBe(true);
  });

  test("blocks the button beside files, under a leader that can't, offline, and on a bad schedule", () => {
    const button = (overrides: Partial<AppState>): unknown =>
      deriveView(state({ repeat: daily, ...overrides }), NOW).button;
    expect(button({ relay: repeating(), attachments: [file] })).toMatchObject({
      label: "Can't repeat files",
      enabled: false,
    });
    expect(button({ relay: repeating([]) })).toMatchObject({ label: "Can't repeat", enabled: false });
    expect(button({ relay: repeating([CAPABILITIES.repeat], { status: "offline" }) })).toMatchObject({
      label: "Can't hold a repeat",
      enabled: false,
    });
    const bad = { ...REPEAT_DRAFT, kind: "cron", cron: "not cron" } as const;
    expect(button({ relay: repeating(), repeat: bad })).toMatchObject({ label: "Fix the schedule", enabled: false });
    expect(deriveView(state({ relay: repeating([]), repeat: daily }), NOW).repeatTile).toMatchObject({ dot: "off" });
  });
});

describe("More options and the chips under the prompt card", () => {
  const leading = { kind: "ready", deviceId: "dev-1", term: 1 } as const;
  const full = relay({
    machines: [
      machine({
        capabilities: [CAPABILITIES.repeat, CAPABILITIES.taskTags, CAPABILITIES.traits],
        exclaves: [{ ...exclave("default"), traits: ["atlas"] }],
      }),
    ],
    scheduler: leading,
  });
  const rows = (s: AppState): readonly string[] =>
    deriveView(s, NOW).moreRows.map((row) => `${row.name}: ${row.value}`);
  const chips = (s: AppState): readonly string[] =>
    deriveView(s, NOW).optionChips.map((chip) => `${chip.name}: ${chip.value}`);

  test("lists each option kept off the grid with its tile's value, only where its tile is offered", () => {
    expect(rows(state())).toEqual(["Autonomy: Checkpoint", "After: None", "Not before: Now"]);
    expect(rows(state({ relay: full }))).toEqual([
      "Autonomy: Checkpoint",
      "After: None",
      "Not before: Now",
      "Repeat: Off",
      "Requires: Any",
      "Ref: None",
    ]);
    expect(rows(state({}, { until: "reported" }))).toContain("After: None · on report");
    expect(deriveView(state({ relay: full }), NOW).moreRows.map((row) => row.sheet)).toEqual([
      "autonomy",
      "after",
      "notBefore",
      "repeat",
      "requires",
      "ref",
    ]);
  });

  test("a fresh form sets nothing, so there are no chips", () => {
    expect(chips(state({ relay: full }))).toEqual([]);
  });

  test("every option off its default is a chip naming the option, in the sheet's order", () => {
    const set = state(
      {
        relay: full,
        autonomy: "auto",
        notBefore: { kind: "in", ms: 3_600_000 },
        repeat: { ...REPEAT_DRAFT, kind: "daily", at: "09:00" },
        ref: { ref: " linear:ENG-1 ", url: "" },
      },
      { after: [{ task: "t-1", after: "merged" }], until: "reported", requires: ["atlas"] },
    );
    const view = deriveView(set, NOW);
    expect(chips(set)).toEqual([
      "Autonomy: Auto",
      "After: 1 task · merged · on report",
      `Not before: ${view.notBeforeTile.value}`,
      "Repeat: Daily at 09:00",
      "Requires: atlas",
      "Ref: linear:ENG-1",
    ]);
    expect(view.optionChips.find((chip) => chip.sheet === "ref")).toMatchObject({ mono: true, dot: null });
  });

  test("the report switch alone, and a ref URL alone, are still shown as set", () => {
    expect(chips(state({}, { until: "reported" }))).toEqual(["After: on report"]);
    // No leader takes tags here, so the Ref tile is gone, but the typed URL must not be out of sight.
    const urlOnly = deriveView(state({ ref: { ref: "", url: "https://linear.app/x" } }), NOW);
    expect(urlOnly.refTile).toBeNull();
    expect(urlOnly.optionChips).toEqual([
      { sheet: "ref", name: "Ref", value: "https://linear.app/x", mono: true, dot: "off" },
    ]);
  });

  test("a chip carries its tile's warning dot", () => {
    const unrouted = state({}, { requires: ["atlas"] });
    expect(deriveView(unrouted, NOW).optionChips).toEqual([
      { sheet: "requires", name: "Requires", value: "atlas", mono: false, dot: "off" },
    ]);
    const bad = state({ relay: full, repeat: { ...REPEAT_DRAFT, kind: "cron", cron: "not cron" } });
    expect(deriveView(bad, NOW).optionChips).toEqual([
      expect.objectContaining({ sheet: "repeat", name: "Repeat", dot: "off" }),
    ]);
    const noRepeat = state({
      relay: relay({ machines: [machine()], scheduler: leading }),
      repeat: { ...REPEAT_DRAFT, kind: "daily", at: "09:00" },
    });
    expect(deriveView(noRepeat, NOW).optionChips).toEqual([
      { sheet: "repeat", name: "Repeat", value: "Daily at 09:00", mono: false, dot: "off" },
    ]);
  });

  test("Not before reads as the time it holds the task until", () => {
    const view = deriveView(state({ notBefore: { kind: "in", ms: 3_600_000 } }), NOW);
    expect(view.optionChips).toEqual([
      { sheet: "notBefore", name: "Not before", value: view.notBeforeTile.value, mono: false, dot: null },
    ]);
    expect(view.notBeforeTile.value).toMatch(/\d/u);
    expect(view.notBeforeTile.value).not.toBe("Now");
  });

  test("a blank ref sends nothing, so it is no chip; a malformed one warns on the chip and the row alike", () => {
    expect(chips(state({ relay: full, ref: { ref: "  ", url: " " } }))).toEqual([]);
    const blank = deriveView(state({ relay: full, ref: { ref: "  ", url: "" } }), NOW);
    expect(blank.moreRows.find((row) => row.sheet === "ref")).toMatchObject({ value: "None", dot: null });
    const untagged = deriveView(state({ relay: relay({ machines: [machine()] }), ref: { ref: "  ", url: "" } }), NOW);
    expect(untagged.refTile).toBeNull();

    const malformed = deriveView(state({ relay: full, ref: { ref: "ENG-1", url: "" } }), NOW);
    expect(malformed.optionChips).toEqual([{ sheet: "ref", name: "Ref", value: "ENG-1", mono: true, dot: "off" }]);
    expect(malformed.moreRows.find((row) => row.sheet === "ref")).toMatchObject({ value: "ENG-1", dot: "off" });
  });
});
