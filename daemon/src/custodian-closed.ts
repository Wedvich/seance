import { displayName, joinSessionTags, type CustodianClosedSession, type SessionTag } from "@seance/shared";
import type { PaneInfo } from "./sessions.ts";

/**
 * A closed session's name for the owner's app (`SessionsResponse.custodianClosed`): the one its live row showed bar the
 * task's title, which the app reads from the task itself by `taskId`. Kept out of `custodian-verbs.ts`'s closure, which
 * must reach no session name (`message-layering.test.ts`): the verb holds only the callback `run-capabilities.ts` wires.
 */
export function closedName(
  info: Pick<PaneInfo, "taskId" | "windowName">,
  tags: Readonly<Record<string, SessionTag>> | undefined,
): CustodianClosedSession {
  const { text, source } = displayName(joinSessionTags(tags), undefined, info.windowName);
  return {
    ...(info.taskId === null ? {} : { taskId: info.taskId }),
    name: text,
    source: source === "task" ? "window" : source,
  };
}
