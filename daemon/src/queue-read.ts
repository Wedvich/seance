import { QUEUE_MAX_TASKS, type QueueReply, type QueueResponse, type Task } from "@seance/shared";
import type { SchedulerLeg } from "./fleet.ts";

/**
 * The tasks among `ids` that `reply` left out, asked by id: the reply keeps the `QUEUE_MAX_TASKS` most relevant,
 * unfinished first, so a finished task falls out, and under a backlog any task does. A leader or broker that predates
 * the filter answers its newest again, so only what was asked for and is missing is kept. Throws what the read throws.
 */
export async function missingTasks(
  leg: Pick<SchedulerLeg, "queue">,
  reply: QueueResponse,
  ids: readonly string[],
): Promise<readonly Task[]> {
  const known = new Set(reply.tasks.map((t) => t.id));
  const missing = [...new Set(ids.filter((id) => !known.has(id)))].slice(0, QUEUE_MAX_TASKS);
  if (missing.length === 0) return [];
  const more = await leg.queue({ tasks: missing });
  if (more === null || "ok" in more) return [];
  const asked = new Set(missing);
  return more.tasks.filter((t) => asked.has(t.id) && !known.has(t.id));
}

/**
 * The leader's queue, with `taskId` in its list whenever the leader holds it: what an op on one task reads before
 * it acts, since the capped list alone would read a task it left out as unknown.
 */
export async function queueWithTask(leg: Pick<SchedulerLeg, "queue">, taskId: string): Promise<QueueReply | null> {
  const reply = await leg.queue();
  if (reply === null || "ok" in reply) return reply;
  const more = await missingTasks(leg, reply, [taskId]);
  return more.length === 0 ? reply : { ...reply, tasks: [...reply.tasks, ...more] };
}
