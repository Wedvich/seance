import { describe, expect, test } from "bun:test";
import {
  CAPABILITIES,
  type DeliverMessageRequest,
  type Machine,
  type MessageReceiptRequest,
  type ReceiptOutcome,
  type SessionMessage,
} from "@seance/shared";
import { machine } from "../test/fake-app-relay.ts";
import { pollUntil } from "../test/fixtures.ts";
import { createMessageRouter } from "./leader-messages.ts";

type Deps = Parameters<typeof createMessageRouter>[0];
type Resolve = Deps["resolve"];

const SECRET = "SECRET-MESSAGE-TEXT";
const SECRET_TITLE = "SECRET-SENDER-TITLE";
const ID = "5f0c1c1e-8a5f-4d3a-9d6e-0a3f4a2b7c11";
const TO = "t-0123456789abcdef";
const RESOLVED = "t-aaaaaaaaaaaaaaaa";
const FROM_TASK = "t-fedcba9876543210";
const SENDER = "d-sender";
const TARGET = "d-target";
const SELF = "d-leader";
const ROUTING = [CAPABILITIES.messages, CAPABILITIES.messageRoute];

const message: SessionMessage = {
  id: ID,
  to: TO,
  kind: "note",
  text: SECRET,
  fromTask: FROM_TASK,
  fromTitle: SECRET_TITLE,
};

interface Harness {
  readonly router: ReturnType<typeof createMessageRouter>;
  readonly delivered: { deviceId: string; request: DeliverMessageRequest }[];
  readonly receipts: { deviceId: string; request: MessageReceiptRequest }[];
  readonly warnings: string[];
}

function harness(
  opts: {
    readonly resolve?: Resolve;
    readonly machines?: readonly Machine[];
    readonly sentFrom?: Deps["sentFrom"];
    readonly deliver?: Deps["deliver"];
    readonly receipt?: Deps["receipt"];
  } = {},
): Harness {
  const delivered: Harness["delivered"] = [];
  const receipts: Harness["receipts"] = [];
  const warnings: string[] = [];
  const router = createMessageRouter({
    resolve: opts.resolve ?? (() => ({ kind: "forward", taskId: RESOLVED, deviceId: TARGET, settled: false })),
    sentFrom: opts.sentFrom ?? (() => "here"),
    machines: () =>
      opts.machines ?? [
        machine({ deviceId: SENDER, name: "MsgBox", capabilities: ROUTING }),
        machine({ deviceId: TARGET, name: "Target", capabilities: ROUTING }),
      ],
    selfDeviceId: SELF,
    deliver:
      opts.deliver ??
      ((deviceId, request) => {
        delivered.push({ deviceId, request });
        return Promise.resolve({ ok: true, outcome: "delivered" });
      }),
    receipt:
      opts.receipt ??
      ((deviceId, request) => {
        receipts.push({ deviceId, request });
        return Promise.resolve({ ok: true, outcome: "delivered" });
      }),
    warn: (line) => warnings.push(line),
  });
  return { router, delivered, receipts, warnings };
}

/** The router's work runs on its own after `onSessionMessage` returns; a negative assertion waits a tick or two. */
const idle = (): Promise<void> => Bun.sleep(30);

const settled = (h: Harness, receipts: number): Promise<void> =>
  pollUntil(() => h.receipts.length >= receipts, `${receipts} receipt(s)`);

const warned = (h: Harness, lines: number): Promise<void> =>
  pollUntil(() => h.warnings.length >= lines, `${lines} warn line(s)`);

describe("createMessageRouter", () => {
  test("forwards to a connected machine advertising routing, then sends the receipt to the sealer", async () => {
    const h = harness({
      resolve: () => ({ kind: "forward", taskId: RESOLVED, deviceId: TARGET, settled: true }),
      deliver: (deviceId, request) => {
        h.delivered.push({ deviceId, request });
        return Promise.resolve({ ok: true, outcome: "ended", reason: "nolistener" });
      },
    });
    expect(h.router.onSessionMessage({ ...message, inReplyTo: ID }, SENDER)).toBe(true);
    await settled(h, 1);
    expect(h.delivered).toEqual([
      {
        deviceId: TARGET,
        request: {
          id: ID,
          taskId: RESOLVED,
          addressed: TO,
          kind: "note",
          text: SECRET,
          fromMachine: "MsgBox",
          origin: SENDER,
          inReplyTo: ID,
          fromTask: FROM_TASK,
          fromTitle: SECRET_TITLE,
          settled: true,
        },
      },
    ]);
    expect(h.receipts).toEqual([
      {
        deviceId: SENDER,
        request: {
          id: ID,
          to: TO,
          kind: "note",
          outcome: "ended",
          fromTask: FROM_TASK,
          taskId: RESOLVED,
          reason: "nolistener",
        },
      },
    ]);
    expect(h.warnings).toEqual([]);
  });

  test("settled is carried only for a settled route", async () => {
    const h = harness();
    h.router.onSessionMessage(message, SENDER);
    await settled(h, 1);
    expect(h.delivered[0]?.request).not.toHaveProperty("settled");
  });

  test("a target that is this leader is delivered to even when absent from the registry, but still needs the capability", async () => {
    const self = harness({
      resolve: () => ({ kind: "forward", taskId: RESOLVED, deviceId: SELF, settled: false }),
      machines: [machine({ deviceId: SENDER, name: "MsgBox", capabilities: ROUTING })],
    });
    self.router.onSessionMessage(message, SENDER);
    await settled(self, 1);
    expect(self.delivered.map((d) => d.deviceId)).toEqual([SELF]);

    const gated = harness({
      resolve: () => ({ kind: "forward", taskId: RESOLVED, deviceId: SELF, settled: false }),
      machines: [
        machine({ deviceId: SENDER, name: "MsgBox", capabilities: ROUTING }),
        machine({ deviceId: SELF, name: "Leader", connected: false, capabilities: [CAPABILITIES.messages] }),
      ],
    });
    gated.router.onSessionMessage(message, SENDER);
    await settled(gated, 1);
    expect(gated.delivered).toEqual([]);
    expect(gated.receipts[0]?.request.outcome).toBe("unsupported");
  });

  test("a disconnected target, a missing one and an unanswered deliver are offline", async () => {
    for (const machines of [
      [
        machine({ deviceId: SENDER, name: "MsgBox", capabilities: ROUTING }),
        machine({ deviceId: TARGET, name: "Target", connected: false, capabilities: ROUTING }),
      ],
      [machine({ deviceId: SENDER, name: "MsgBox", capabilities: ROUTING })],
    ]) {
      const h = harness({ machines });
      h.router.onSessionMessage(message, SENDER);
      // oxlint-disable-next-line no-await-in-loop -- one harness at a time
      await settled(h, 1);
      expect(h.delivered).toEqual([]);
      expect(h.receipts[0]?.request.outcome).toBe("offline");
    }
    for (const code of ["unreachable", "undelivered"] as const) {
      const h = harness({ deliver: () => Promise.resolve({ ok: false, code, message: "gone" }) });
      h.router.onSessionMessage(message, SENDER);
      // oxlint-disable-next-line no-await-in-loop -- one harness at a time
      await settled(h, 1);
      expect(h.receipts[0]?.request.outcome).toBe("offline");
    }
  });

  test("a refusal from the target, or a target without routing, is unsupported and worded once in the log", async () => {
    const refused = harness({
      deliver: () => Promise.resolve({ ok: false, code: "unsupported", message: "no" }),
    });
    refused.router.onSessionMessage(message, SENDER);
    await settled(refused, 1);
    expect(refused.receipts[0]?.request.outcome).toBe("unsupported");
    expect(refused.warnings).toHaveLength(1);
    expect(refused.warnings[0]).toContain("refused code=unsupported");

    const mismatched = harness({
      deliver: () => Promise.resolve({ ok: false, code: "invalid_request", message: "no" }),
    });
    mismatched.router.onSessionMessage(message, SENDER);
    await settled(mismatched, 1);
    expect(mismatched.receipts[0]?.request.outcome).toBe("unsupported");

    const old = harness({
      machines: [
        machine({ deviceId: SENDER, name: "MsgBox", capabilities: ROUTING }),
        machine({ deviceId: TARGET, name: "Target", capabilities: [CAPABILITIES.messages] }),
      ],
    });
    old.router.onSessionMessage(message, SENDER);
    await settled(old, 1);
    expect(old.delivered).toEqual([]);
    expect(old.receipts[0]?.request.outcome).toBe("unsupported");
  });

  test("a target whose handler crashed did not answer: offline, not a prompt to update it", async () => {
    for (const code of ["internal_error", "too_large"] as const) {
      const h = harness({ deliver: () => Promise.resolve({ ok: false, code, message: "m" }) });
      h.router.onSessionMessage(message, SENDER);
      // oxlint-disable-next-line no-await-in-loop -- one harness at a time
      await settled(h, 1);
      expect(h.receipts[0]?.request.outcome).toBe("offline");
      expect(h.warnings).toHaveLength(1);
      expect(h.warnings[0]).toContain(`refused code=${code}`);
    }
  });

  test("a resolution of held, ended or unknown is a receipt and no deliver", async () => {
    const routes: { route: ReturnType<Resolve>; outcome: ReceiptOutcome; taskId: string | undefined }[] = [
      { route: { kind: "held", taskId: RESOLVED }, outcome: "held", taskId: RESOLVED },
      { route: { kind: "ended", taskId: RESOLVED }, outcome: "ended", taskId: RESOLVED },
      { route: { kind: "unknown" }, outcome: "unknown", taskId: undefined },
    ];
    for (const { route, outcome, taskId } of routes) {
      const h = harness({ resolve: () => route });
      h.router.onSessionMessage(message, SENDER);
      // oxlint-disable-next-line no-await-in-loop -- one harness at a time
      await settled(h, 1);
      expect(h.delivered).toEqual([]);
      expect(h.receipts[0]?.request.outcome).toBe(outcome);
      expect(h.receipts[0]?.request.taskId).toBe(taskId);
    }
  });

  test("an untasked sender is forwarded and gets a receipt naming no task: its own daemon's sent table finds the pane", async () => {
    const h = harness();
    const { fromTask: _task, fromTitle: _title, ...untasked } = message;
    expect(h.router.onSessionMessage(untasked, SENDER)).toBe(true);
    await settled(h, 1);
    expect(h.delivered).toHaveLength(1);
    expect(h.delivered[0]?.request).not.toHaveProperty("fromTask");
    expect(h.delivered[0]?.request).not.toHaveProperty("fromTitle");
    expect(h.receipts).toEqual([
      { deviceId: SENDER, request: { id: ID, to: TO, kind: "note", outcome: "delivered", taskId: RESOLVED } },
    ]);
  });

  test("a fromTask placed on another machine is dropped: no deliver, no receipt, one line", async () => {
    const h = harness({ sentFrom: () => "elsewhere" });
    expect(h.router.onSessionMessage(message, SENDER)).toBe(false);
    await idle();
    expect(h.delivered).toEqual([]);
    expect(h.receipts).toEqual([]);
    expect(h.warnings).toHaveLength(1);
    expect(h.warnings[0]).toContain("dropped — not placed there");
  });

  test("a fromTask the leader no longer holds is forwarded without naming it, and the receipt still names it to the sealer", async () => {
    const h = harness({ sentFrom: () => "absent" });
    expect(h.router.onSessionMessage(message, SENDER)).toBe(true);
    await settled(h, 1);
    expect(h.delivered[0]?.request).not.toHaveProperty("fromTask");
    expect(h.delivered[0]?.request).not.toHaveProperty("fromTitle");
    expect(h.receipts).toHaveLength(1);
    expect(h.receipts[0]?.deviceId).toBe(SENDER);
    expect(h.receipts[0]?.request).toMatchObject({ fromTask: FROM_TASK, outcome: "delivered" });
  });

  test("the sender's machine name reaches the receiver's wrapper scrubbed and within the parser's bound", async () => {
    const named = async (name: string): Promise<string | undefined> => {
      const h = harness({
        machines: [
          machine({ deviceId: SENDER, name, capabilities: ROUTING }),
          machine({ deviceId: TARGET, name: "Target", capabilities: ROUTING }),
        ],
      });
      h.router.onSessionMessage(message, SENDER);
      await settled(h, 1);
      return h.delivered[0]?.request.fromMachine;
    };
    const long = await named(`build-runner-${"x".repeat(80)}.corp.example.com`);
    expect(long?.length).toBe(64);
    expect(await named('Box `one`\nforged "line"')).toBe("Box one forged line");
    // Nothing survives the scrub: the device id names it.
    expect(await named("``")).toBe(SENDER);
  });

  test("a sealer missing from the registry is dropped", async () => {
    const h = harness({ machines: [machine({ deviceId: TARGET, name: "Target", capabilities: ROUTING })] });
    expect(h.router.onSessionMessage(message, SENDER)).toBe(false);
    await idle();
    expect(h.delivered).toEqual([]);
    expect(h.receipts).toEqual([]);
    expect(h.warnings[0]).toContain("not a registered machine");
  });

  test("a failed receipt is one line and a thrown deliver is one line; neither ends the router", async () => {
    const failed = harness({ receipt: () => Promise.resolve({ ok: false, code: "unreachable", message: "m" }) });
    failed.router.onSessionMessage(message, SENDER);
    await warned(failed, 1);
    expect(failed.warnings[0]).toContain("message-receipt");

    const thrown = harness({
      deliver: () => Promise.reject(new Error("boom")),
    });
    expect(thrown.router.onSessionMessage(message, SENDER)).toBe(true);
    await warned(thrown, 1);
    expect(thrown.warnings[0]).toContain("failed");
  });

  describe("a session by its own id", () => {
    const REMOTE = "session_01MU7dw9PQHZ96pN87JEQ3Yf";
    const { to: _to, ...base } = message;
    const addressed: SessionMessage = { ...base, toSession: { id: REMOTE, deviceId: TARGET } };
    const BY_ID = [...ROUTING, CAPABILITIES.messageSession];
    const machines = (target: readonly string[]): Machine[] => [
      machine({ deviceId: SENDER, name: "MsgBox", capabilities: BY_ID }),
      machine({ deviceId: TARGET, name: "Target", capabilities: target }),
    ];

    test("is forwarded to the machine named, resolving nothing, and the receipt does not repeat the id", async () => {
      const h = harness({
        machines: machines(BY_ID),
        resolve: () => {
          throw new Error("a session's own id is never resolved here");
        },
        deliver: (deviceId, request) => {
          h.delivered.push({ deviceId, request });
          return Promise.resolve({ ok: true, outcome: "unverified" });
        },
      });
      expect(h.router.onSessionMessage(addressed, SENDER)).toBe(true);
      await settled(h, 1);
      expect(h.delivered).toEqual([
        {
          deviceId: TARGET,
          request: {
            id: ID,
            kind: "note",
            text: SECRET,
            fromMachine: "MsgBox",
            origin: SENDER,
            fromTask: FROM_TASK,
            fromTitle: SECRET_TITLE,
            toSession: REMOTE,
          },
        },
      ]);
      expect(h.receipts).toEqual([
        {
          deviceId: SENDER,
          request: { id: ID, kind: "note", outcome: "unverified", fromTask: FROM_TASK, session: true },
        },
      ]);
    });

    test("a target that predates it is unsupported, never forwarded; an absent one is offline", async () => {
      const old = harness({ machines: machines(ROUTING) });
      old.router.onSessionMessage(addressed, SENDER);
      await settled(old, 1);
      expect(old.delivered).toEqual([]);
      expect(old.receipts[0]?.request.outcome).toBe("unsupported");

      const gone = harness({ machines: machines(BY_ID).slice(0, 1) });
      gone.router.onSessionMessage(addressed, SENDER);
      await settled(gone, 1);
      expect(gone.receipts[0]?.request.outcome).toBe("offline");
    });

    test("an untasked sender keeps its window name; one whose task the leader lost is named by neither", async () => {
      const { fromTask: _task, ...untasked } = addressed;
      const named = harness({ machines: machines(BY_ID) });
      named.router.onSessionMessage(untasked, SENDER);
      await settled(named, 1);
      expect(named.delivered[0]?.request).toMatchObject({ fromTitle: SECRET_TITLE });
      expect(named.delivered[0]?.request).not.toHaveProperty("fromTask");

      const absent = harness({ machines: machines(BY_ID), sentFrom: () => "absent" });
      absent.router.onSessionMessage(addressed, SENDER);
      await settled(absent, 1);
      expect(absent.delivered[0]?.request).not.toHaveProperty("fromTitle");
    });

    test("a warn line for a refused one carries neither the text nor the session's id", async () => {
      const h = harness({
        machines: machines(BY_ID),
        deliver: () => Promise.resolve({ ok: false, code: "unsupported", message: SECRET }),
      });
      h.router.onSessionMessage(addressed, SENDER);
      await warned(h, 1);
      for (const line of h.warnings) {
        expect(line).not.toContain(SECRET);
        expect(line).not.toContain(REMOTE);
      }
    });
  });

  describe("a reply by handle", () => {
    const HANDLE_ID = "0b9d7a54-3c1e-4f6a-8a21-7d5e9c4b1f02";
    const { to: _to, ...base } = message;
    const reply: SessionMessage = { ...base, replyTo: { id: HANDLE_ID, deviceId: TARGET } };
    const REPLYING = [...ROUTING, CAPABILITIES.messageReply];
    const machines = (target: readonly string[]): Machine[] => [
      machine({ deviceId: SENDER, name: "MsgBox", capabilities: REPLYING }),
      machine({ deviceId: TARGET, name: "Target", capabilities: target }),
    ];

    test("is forwarded to the machine the handle names, resolving nothing, carrying its origin and no task address", async () => {
      let resolved = 0;
      const h = harness({
        machines: machines(REPLYING),
        resolve: () => {
          resolved += 1;
          return { kind: "unknown" };
        },
      });
      expect(h.router.onSessionMessage(reply, SENDER)).toBe(true);
      await settled(h, 1);
      expect(resolved).toBe(0);
      expect(h.delivered).toEqual([
        {
          deviceId: TARGET,
          request: {
            id: ID,
            kind: "note",
            text: SECRET,
            fromMachine: "MsgBox",
            origin: SENDER,
            fromTask: FROM_TASK,
            fromTitle: SECRET_TITLE,
            replyTo: HANDLE_ID,
          },
        },
      ]);
      // The receipt names the reply by its id and no task, and the sealer's own daemon finds the pane or the task.
      expect(h.receipts).toEqual([
        { deviceId: SENDER, request: { id: ID, kind: "note", outcome: "delivered", fromTask: FROM_TASK } },
      ]);
    });

    test("a target that routes messages but predates replies is unsupported, never forwarded", async () => {
      const h = harness({ machines: machines(ROUTING) });
      h.router.onSessionMessage(reply, SENDER);
      await settled(h, 1);
      expect(h.delivered).toEqual([]);
      expect(h.receipts[0]?.request.outcome).toBe("unsupported");
    });

    test("an offline or unregistered target is offline, and the target's own answer is passed on", async () => {
      const off = harness({ machines: [machine({ deviceId: SENDER, name: "MsgBox", capabilities: REPLYING })] });
      off.router.onSessionMessage(reply, SENDER);
      await settled(off, 1);
      expect(off.receipts[0]?.request.outcome).toBe("offline");
      const ended = harness({
        machines: machines(REPLYING),
        deliver: () => Promise.resolve({ ok: true, outcome: "ended" }),
      });
      ended.router.onSessionMessage(reply, SENDER);
      await settled(ended, 1);
      expect(ended.receipts[0]?.request.outcome).toBe("ended");
    });

    test("an untasked sender is forwarded without a task and its receipt names none", async () => {
      const h = harness({ machines: machines(REPLYING) });
      const { fromTask: _task, fromTitle: _title, ...untasked } = reply;
      h.router.onSessionMessage(untasked, SENDER);
      await settled(h, 1);
      expect(h.delivered[0]?.request).not.toHaveProperty("fromTask");
      expect(h.receipts[0]?.request).toEqual({ id: ID, kind: "note", outcome: "delivered" });
    });

    test("a reply whose sending task is placed elsewhere is dropped like any message", async () => {
      const h = harness({ machines: machines(REPLYING), sentFrom: () => "elsewhere" });
      expect(h.router.onSessionMessage(reply, SENDER)).toBe(false);
      expect(h.warnings).toHaveLength(1);
      await idle();
      expect(h.delivered).toEqual([]);
      expect(h.receipts).toEqual([]);
    });

    test("a warn line for a refused reply carries neither the text, the handle nor the message id", async () => {
      const h = harness({
        machines: machines(REPLYING),
        deliver: () => Promise.resolve({ ok: false, code: "unsupported", message: SECRET }),
      });
      h.router.onSessionMessage(reply, SENDER);
      await warned(h, 1);
      for (const line of h.warnings) {
        expect(line).not.toContain(SECRET);
        expect(line).not.toContain(HANDLE_ID);
        expect(line).not.toContain(ID);
      }
    });
  });

  test("no warn line carries the text or the sender's title", async () => {
    const scenarios: Harness[] = [
      harness({ sentFrom: () => "elsewhere" }),
      harness({ machines: [] }),
      harness({ deliver: () => Promise.resolve({ ok: false, code: "unsupported", message: SECRET }) }),
      harness({ receipt: () => Promise.resolve({ ok: false, code: "unreachable", message: SECRET }) }),
      harness({ deliver: () => Promise.reject(new Error("boom")) }),
    ];
    for (const h of scenarios) {
      h.router.onSessionMessage(message, SENDER);
      // Three scenarios warn after an await: poll for the line, so the checks below read a real one.
      // oxlint-disable-next-line no-await-in-loop -- one harness at a time
      await warned(h, 1);
    }
    const lines = scenarios.flatMap((h) => h.warnings);
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) {
      expect(line).not.toContain(SECRET);
      expect(line).not.toContain(SECRET_TITLE);
      expect(line).not.toContain(ID);
    }
  });
});
