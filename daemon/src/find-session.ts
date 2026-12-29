import {
  CAPABILITIES,
  CONVERSATION_PREFIX,
  isAgentSessionId,
  parseClaudeLink,
  parseSessionAddressInput,
  parseTags,
  schedulerErrorText,
  SESSION_ID_AMBIGUOUS,
  SESSION_ID_MOVED,
  type Machine,
  type SessionEntry,
  type SessionsResponse,
  type Task,
  type TaskState,
} from "@seance/shared";
import type { EnqueueSurface } from "./audit.ts";
import { leaderAdvertises } from "./auto.ts";
import type { FleetLease } from "./fleet.ts";

/**
 * What the caller asked for: a link's remote session id, `session:<conversation id>`, a bare UUID (a conversation id or
 * a task id: both are read, since nothing in it says which) or a window's exact name.
 */
type Sought =
  | { readonly by: "remote" | "conversation" | "uuid"; readonly id: string }
  | { readonly by: "window"; readonly name: string };

/** A task whose session the link names. */
export interface FoundTask {
  readonly taskId: string;
  readonly state: TaskState;
  readonly title?: string;
  /** Where it was placed, by name where the registry knows it, else by device id. */
  readonly machine?: string;
  /** Its machine is not connected now: a pass needs that machine to push, a continue its ledger and worktree. */
  readonly away?: true;
}

/** A live session the link names, on a connected machine. */
export interface FoundSession {
  readonly machine: string;
  readonly window: string;
  /** The pane id `despawn_session` takes. */
  readonly pane?: string;
  /** Its task, or absent for a session started by hand. */
  readonly taskId?: string;
  /** Its conversation id, where its machine verified it: what `send_message` takes as `session:<id>`. */
  readonly conversation?: string;
}

export interface FindAnswer {
  /** What was searched for, as an answer names it: the remote session id or UUID given, or that it was a window name. */
  readonly sought: string;
  readonly by: Sought["by"];
  /** `share-key`: the id was derived from a `cshk_` key's body (DESIGN.md, "Finding a session by its link"). */
  readonly form?: "share-key";
  readonly tasks: readonly FoundTask[];
  readonly sessions: readonly FoundSession[];
  /** Machines not connected now: a hand-started session there cannot be found until it reconnects. */
  readonly offline: readonly string[];
  /** What the answer could not cover: a queue that could not be read, machines that did not answer. */
  readonly gaps: readonly string[];
}

export type FindOutcome =
  | { readonly ok: true; readonly answer: FindAnswer }
  | { readonly ok: false; readonly text: string };

function soughtOf(input: string): Sought | { readonly refused: string } {
  const address = parseSessionAddressInput(input);
  if (address.ok) return { by: address.kind === "link" ? "remote" : "conversation", id: address.id };
  if (address.refused !== undefined) return { refused: address.refused };
  const given = input.trim();
  if (isAgentSessionId(given)) return { by: "uuid", id: given };
  return given === "" ? { refused: "nothing to look for" } : { by: "window", name: given };
}

/**
 * Which task, or which live session, a claude.ai/code link, a conversation id, a task id or a window's exact name names
 * (DESIGN.md, "Finding a session by its link"). A read that matches whole values only, hands out no remote session id
 * the caller did not give, and acts on nothing. What it answers is a task id or a pane, which the acting tools then take and check as they always
 * do. Several matches are all answered: `remoteSession` and `agent.remote` are a session's claim, so two may name one
 * id, and the caller chooses.
 */
export async function findSession(lease: FleetLease, input: string, surface: EnqueueSurface): Promise<FindOutcome> {
  const label = surface === "mcp" ? "find_session" : "find";
  const sought = soughtOf(input);
  if ("refused" in sought) return { ok: false, text: `${label} refused: ${sought.refused}` };
  const link = parseClaudeLink(input);
  const nameOf = (deviceId: string): string => lease.machines.find((m) => m.deviceId === deviceId)?.name ?? deviceId;
  const connected = lease.machines.filter((m) => m.connected);
  const [queued, live] = await Promise.all([
    tasksFor(lease, sought),
    Promise.all(connected.map((machine) => sessionsFor(lease, machine, sought))),
  ]);
  const tasks = queued.ok
    ? queued.tasks.map((task): FoundTask => {
        const deviceId = task.assignment?.deviceId;
        return {
          taskId: task.id,
          state: task.state,
          ...(task.spec.title === undefined ? {} : { title: task.spec.title }),
          ...(deviceId === undefined ? {} : { machine: nameOf(deviceId) }),
          ...(deviceId === undefined || connected.some((m) => m.deviceId === deviceId) ? {} : { away: true }),
        };
      })
    : [];
  return {
    ok: true,
    answer: {
      sought: sought.by === "window" ? "that exact window name" : sought.id,
      by: sought.by,
      ...(link.ok && link.form === "share-key" ? { form: "share-key" as const } : {}),
      tasks,
      sessions: live.flatMap((found) => (found.ok ? found.sessions : [])),
      offline: lease.machines.filter((m) => !m.connected).map((m) => m.name),
      gaps: [
        ...(queued.ok ? (queued.gap === undefined ? [] : [queued.gap]) : [queued.gap]),
        ...live.flatMap((found) => (found.ok ? [] : [found.gap])),
      ],
    },
  };
}

type Queued =
  | { readonly ok: true; readonly tasks: readonly Task[]; readonly gap?: string }
  | { readonly ok: false; readonly gap: string };

async function tasksFor(lease: FleetLease, sought: Sought): Promise<Queued> {
  // No record names a conversation or a window that a live session's own listing does not.
  if (sought.by === "window" || sought.by === "conversation") return { ok: true, tasks: [] };
  const { id } = sought;
  const byLink = sought.by === "remote";
  const { scheduler } = lease;
  if (scheduler === null) return { ok: false, gap: "the queue: this machine's daemon is older than the scheduler" };
  // Offer only what the leader advertises; an older one answers its capped list, which is filtered here all the same.
  const filtered = leaderAdvertises({ machines: lease.machines, scheduler }, CAPABILITIES.queueRemote);
  let reply: Awaited<ReturnType<typeof scheduler.queue>>;
  try {
    reply = await scheduler.queue(byLink && filtered ? { remote: id } : undefined);
  } catch (err) {
    return { ok: false, gap: `the queue could not be read (${err instanceof Error ? err.message : String(err)})` };
  }
  if (reply === null) return { ok: false, gap: "the queue's answer was unreadable (a seanced version mismatch?)" };
  if ("ok" in reply) return { ok: false, gap: `the queue: ${schedulerErrorText(reply.code)}` };
  const tasks = reply.tasks.filter((task) => (byLink ? task.remoteSession : task.id) === id);
  return filtered || !byLink
    ? { ok: true, tasks }
    : {
        ok: true,
        tasks,
        gap: "the scheduler's leader predates lookups by link, so only the tasks its list shows were searched",
      };
}

type Live =
  | { readonly ok: true; readonly sessions: readonly FoundSession[] }
  | { readonly ok: false; readonly gap: string };

/** Whether a session is one sought, by whole values only. Tags come through the tag parser, so each is of its shape. */
function matches(entry: SessionEntry, sought: Sought, tags: ReturnType<typeof parseTags>): boolean {
  if (sought.by === "window") return entry.window === sought.name;
  if (sought.by === "remote") return tags?.["agent.remote"]?.value === sought.id;
  return tags?.["agent.session"]?.value === sought.id || (sought.by === "uuid" && entry.taskId === sought.id);
}

async function sessionsFor(lease: FleetLease, machine: Machine, sought: Sought): Promise<Live> {
  let reply: SessionsResponse | { readonly ok: false };
  try {
    reply = await lease.request<SessionsResponse>(machine.deviceId, "sessions", {});
  } catch {
    return { ok: false, gap: `${machine.name}'s sessions did not answer` };
  }
  if ("ok" in reply || !Array.isArray(reply.sessions)) {
    return { ok: false, gap: `${machine.name}'s sessions could not be read` };
  }
  const sessions = reply.sessions.flatMap((entry): FoundSession[] => {
    const tags = parseTags(entry.tags, { scope: "session" });
    if (!matches(entry, sought, tags)) return [];
    const conversation = tags?.["agent.session"];
    return [
      {
        machine: machine.name,
        window: entry.window,
        ...(entry.id === undefined ? {} : { pane: entry.id }),
        ...(entry.taskId === undefined ? {} : { taskId: entry.taskId }),
        ...(conversation?.verified === true ? { conversation: conversation.value } : {}),
      },
    ];
  });
  return { ok: true, sessions };
}

export type Located = { readonly ok: true; readonly deviceId: string } | { readonly ok: false; readonly text: string };

/**
 * The one machine a session message addressed by `id` goes to (DESIGN.md, "Session messages", "By the session's own
 * id"). Only where to ask: the daemon there checks the id again at the delivery, and settles which of its own sessions
 * holds a link two of them claim. Two machines claiming one id is refused here, since no one daemon can see both.
 */
export async function locateSession(lease: FleetLease, id: string): Promise<Located> {
  const sought: Sought = { by: isAgentSessionId(id) ? "conversation" : "remote", id };
  const connected = lease.machines.filter((m) => m.connected);
  const live = await Promise.all(
    connected.map(async (machine) => ({ machine, found: await sessionsFor(lease, machine, sought) })),
  );
  const [only, ...others] = live.filter(({ found }) => found.ok && found.sessions.length > 0);
  if (others.length > 0) return { ok: false, text: `${SESSION_ID_AMBIGUOUS}; nothing was sent` };
  if (only !== undefined) {
    if (only.machine.capabilities?.includes(CAPABILITIES.messageSession) === true) {
      return { ok: true, deviceId: only.machine.deviceId };
    }
    return {
      ok: false,
      text: `${only.machine.name}'s daemon takes no message by a session's own id yet — it needs \`seance update\`; nothing was sent`,
    };
  }
  const queued = await tasksFor(lease, sought);
  const task = queued.ok ? queued.tasks[0] : undefined;
  const away = lease.machines.filter((m) => !m.connected).map((m) => m.name);
  return {
    ok: false,
    text: [
      `${SESSION_ID_MOVED}; nothing was sent`,
      ...(task === undefined ? [] : [`Task ${task.id} (${task.state}) held that link: address it by its task id`]),
      ...(away.length === 0 ? [] : [`Not connected, so not searched: ${away.join(", ")}`]),
      ...live.flatMap(({ found }) => (found.ok ? [] : [found.gap])),
    ].join(". "),
  };
}

/** What to do next with each kind of match, in the caller's own verbs. */
const NEXT: Readonly<Record<EnqueueSurface, { readonly task: string; readonly untasked: string }>> = {
  mcp: {
    task: "Act on it by its task id: pass_task while running, continue_task once its session ended or its PR is blocked, send_message to it, cancel_task.",
    untasked:
      "A session started by hand has no task: it cannot be passed or continued, send_message takes its conversation id as session:<id> or its claude.ai link, and despawn_session takes its pane id.",
  },
  cli: {
    task: "Act on it by its task id: seance pass while running, seance continue once its session ended or its PR is blocked, seance cancel.",
    untasked:
      "A session started by hand has no task: it cannot be passed or continued, and seance despawn takes its pane id on its machine.",
  },
};

/** The answer as a person or a model reads it: what matched, then what could not be searched. */
export function findAnswerText(answer: FindAnswer, surface: EnqueueSurface): string {
  const { sought, by, tasks, sessions, offline, gaps } = answer;
  const lines: string[] = [];
  for (const task of tasks) {
    const where = task.machine === undefined ? "" : ` on ${task.machine}`;
    const title = task.title === undefined ? "" : ` ${JSON.stringify(task.title)}`;
    const away = task.away === true ? " (not connected: passing or continuing it waits for that machine)" : "";
    lines.push(`task ${task.taskId}${title}: ${task.state}${where}${away}`);
  }
  const untasked = sessions.filter((s) => s.taskId === undefined || !tasks.some((t) => t.taskId === s.taskId));
  for (const session of untasked) {
    const pane = session.pane === undefined ? "" : ` (pane ${session.pane})`;
    const owner = session.taskId === undefined ? "started by hand" : `task ${session.taskId}`;
    const conversation =
      session.conversation === undefined ? "" : `, conversation ${CONVERSATION_PREFIX}${session.conversation}`;
    lines.push(
      `live session in window ${JSON.stringify(session.window)}${pane} on ${session.machine}: ${owner}${conversation}`,
    );
  }
  if (lines.length === 0) {
    lines.push(`no task, and no live session on a connected machine, ${by === "window" ? "has" : "holds"} ${sought}`);
    if (offline.length > 0) {
      lines.push(
        `not connected: ${offline.join(", ")}. A session started by hand there cannot be found until its machine reconnects, and nothing on its disk is reachable meanwhile`,
      );
    }
  } else {
    if (tasks.length > 0 || untasked.some((s) => s.taskId !== undefined)) lines.push(NEXT[surface].task);
    if (untasked.some((s) => s.taskId === undefined)) lines.push(NEXT[surface].untasked);
    if (tasks.length + untasked.length > 1) {
      lines.push(
        by === "window"
          ? "More than one has this window name: a session can name its own window, so check the machine and the task."
          : by === "remote"
            ? "More than one claims this link: a link is a session's own claim, so check the title and machine."
            : "More than one matches this id: check the title and machine.",
      );
    }
  }
  if (answer.form === "share-key") {
    lines.push(
      `(${sought} was read from the link's cshk_ key; if Claude Code changes that key's shape, the lookup can miss.)`,
    );
  }
  if (gaps.length > 0) lines.push(`Not searched: ${gaps.join("; ")}.`);
  return lines.join("\n");
}
