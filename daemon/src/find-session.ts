import {
  CAPABILITIES,
  CLAUDE_LINK_REFUSALS,
  parseClaudeLink,
  parseTags,
  schedulerErrorText,
  type Machine,
  type SessionsResponse,
  type Task,
  type TaskState,
} from "@seance/shared";
import type { EnqueueSurface } from "./audit.ts";
import { leaderAdvertises } from "./auto.ts";
import type { FleetLease } from "./fleet.ts";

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
}

export interface FindAnswer {
  readonly remote: string;
  /** `share-key`: `remote` was derived from a `cshk_` key's body (DESIGN.md, "Finding a session by its link"). */
  readonly form: "session" | "share-key";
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

/**
 * Which task, or which live session, a claude.ai/code link names (DESIGN.md, "Finding a session by its link"). A read
 * that matches only on what the caller already holds: it hands out no remote session id the caller did not give, and
 * acts on nothing. What it answers is a task id or a pane, which the acting tools then take and check as they always
 * do. Several matches are all answered: `remoteSession` and `agent.remote` are a session's claim, so two may name one
 * id, and the caller chooses.
 */
export async function findSession(lease: FleetLease, input: string, surface: EnqueueSurface): Promise<FindOutcome> {
  const label = surface === "mcp" ? "find_session" : "find";
  const link = parseClaudeLink(input);
  if (!link.ok) return { ok: false, text: `${label} refused: ${CLAUDE_LINK_REFUSALS[link.code]}` };
  const { remote } = link;
  const nameOf = (deviceId: string): string => lease.machines.find((m) => m.deviceId === deviceId)?.name ?? deviceId;
  const connected = lease.machines.filter((m) => m.connected);
  const [queued, live] = await Promise.all([
    tasksFor(lease, remote),
    Promise.all(connected.map((machine) => sessionsFor(lease, machine, remote))),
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
      remote,
      form: link.form,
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

async function tasksFor(lease: FleetLease, remote: string): Promise<Queued> {
  const { scheduler } = lease;
  if (scheduler === null) return { ok: false, gap: "the queue: this machine's daemon is older than the scheduler" };
  // Offer only what the leader advertises; an older one answers its capped list, which is filtered here all the same.
  const filtered = leaderAdvertises({ machines: lease.machines, scheduler }, CAPABILITIES.queueRemote);
  let reply: Awaited<ReturnType<typeof scheduler.queue>>;
  try {
    reply = await scheduler.queue(filtered ? { remote } : undefined);
  } catch (err) {
    return { ok: false, gap: `the queue could not be read (${err instanceof Error ? err.message : String(err)})` };
  }
  if (reply === null) return { ok: false, gap: "the queue's answer was unreadable (a seanced version mismatch?)" };
  if ("ok" in reply) return { ok: false, gap: `the queue: ${schedulerErrorText(reply.code)}` };
  const tasks = reply.tasks.filter((task) => task.remoteSession === remote);
  return filtered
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

async function sessionsFor(lease: FleetLease, machine: Machine, remote: string): Promise<Live> {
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
    // Read through the tag parser, so `agent.remote` passed `isRemoteSessionId` here too.
    const tags = parseTags(entry.tags, { scope: "session" });
    if (tags?.["agent.remote"]?.value !== remote) return [];
    return [
      {
        machine: machine.name,
        window: entry.window,
        ...(entry.id === undefined ? {} : { pane: entry.id }),
        ...(entry.taskId === undefined ? {} : { taskId: entry.taskId }),
      },
    ];
  });
  return { ok: true, sessions };
}

/** What to do next with each kind of match, in the caller's own verbs. */
const NEXT: Readonly<Record<EnqueueSurface, { readonly task: string; readonly untasked: string }>> = {
  mcp: {
    task: "Act on it by its task id: pass_task while running, continue_task once its session ended or its PR is blocked, send_message to it, cancel_task.",
    untasked:
      "A session started by hand has no task: it cannot be passed or continued, send_message reaches it only as a reply to a message it sent, and despawn_session takes its pane id.",
  },
  cli: {
    task: "Act on it by its task id: seance pass while running, seance continue once its session ended or its PR is blocked, seance cancel.",
    untasked:
      "A session started by hand has no task: it cannot be passed or continued, and seance despawn takes its pane id on its machine.",
  },
};

/** The answer as a person or a model reads it: what matched, then what could not be searched. */
export function findAnswerText(answer: FindAnswer, surface: EnqueueSurface): string {
  const { remote, tasks, sessions, offline, gaps } = answer;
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
    lines.push(`live session in window ${JSON.stringify(session.window)}${pane} on ${session.machine}: ${owner}`);
  }
  if (lines.length === 0) {
    lines.push(`no task, and no live session on a connected machine, holds ${remote}`);
    if (offline.length > 0) {
      lines.push(
        `not connected: ${offline.join(", ")}. A session started by hand there cannot be found until its machine reconnects, and nothing on its disk is reachable meanwhile`,
      );
    }
  } else {
    if (tasks.length > 0 || untasked.some((s) => s.taskId !== undefined)) lines.push(NEXT[surface].task);
    if (untasked.some((s) => s.taskId === undefined)) lines.push(NEXT[surface].untasked);
    if (tasks.length + untasked.length > 1) {
      lines.push("More than one claims this link: a link is a session's own claim, so check the title and machine.");
    }
  }
  if (answer.form === "share-key") {
    lines.push(
      `(${remote} was read from the link's cshk_ key; if Claude Code changes that key's shape, the lookup can miss.)`,
    );
  }
  if (gaps.length > 0) lines.push(`Not searched: ${gaps.join("; ")}.`);
  return lines.join("\n");
}
