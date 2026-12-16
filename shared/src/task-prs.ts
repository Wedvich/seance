import type { Task, TaskPr } from "./types.ts";
import { parseGithubPr } from "./watch.ts";

/**
 * Every PR its session reported, oldest first: `prs`, with `prUrl` appended when it is not
 * among them — a record from an older leader carries `prUrl` alone, and one an older leader
 * rewrote has lost `prs`. Empty with no `prUrl`: a list without a primary is no list.
 */
export function taskPrs(task: Pick<Task, "prUrl" | "prs">): readonly TaskPr[] {
  const { prUrl, prs = [] } = task;
  if (prUrl === undefined) return [];
  return prs.some((pr) => pr.url === prUrl) ? prs : [...prs, { url: prUrl }];
}

/** The PR a task stands on (`Task.prUrl`): the newest not read closed, else the newest. */
export function primaryPr(prs: readonly TaskPr[]): string | undefined {
  return (prs.findLast((pr) => pr.closed !== true) ?? prs.at(-1))?.url;
}

/**
 * The origin key (`github.com/<owner>/<repo>`, lowercased, as the scan keys a clone) of the repo a GitHub PR URL is
 * in; null for any other URL. What tells a task's own PR from one in a repo whose branch a pass carries.
 */
export function prRepoKey(url: string): string | null {
  const pr = parseGithubPr(url);
  return pr === null ? null : `github.com/${pr.owner}/${pr.repo}`.toLowerCase();
}

/**
 * Whether a pass of `task` would carry a branch in another repo (DESIGN.md, "Carried branches"): an open PR its record
 * holds there, or a successor's own carried branch. What needs `CAPABILITIES.successorCarried` of a pass's leader and
 * machine.
 */
export function carriesBranches(task: Pick<Task, "prUrl" | "prs" | "spec">): boolean {
  const prs = taskPrs(task);
  // As the leader reads them (`splitPrs`, `carriedRepos`): a PR-less carried branch is carried on, and a carried PR
  // the record does not hold is read there; one it holds is the record's, below, and carries nothing once read closed.
  if ((task.spec.carried ?? []).some((c) => c.pr === undefined || !prs.some((pr) => pr.url === c.pr))) return true;
  return prs.some((pr) => {
    if (pr.closed === true) return false;
    const key = prRepoKey(pr.url);
    return key !== null && !prInRepo(key, task.spec.repo);
  });
}

/**
 * Whether a PR's repo key (`prRepoKey`) names the repo of a clone's origin key: the same key, or the same
 * `<owner>/<repo>` under another host, since an SSH host alias (`git@github-work:o/r`) keys a GitHub clone as
 * `github-work/o/r`. A PR read as another repo's when it is the task's own would refuse every pass.
 */
export function prInRepo(prKey: string, origin: string): boolean {
  if (prKey === origin) return true;
  const path = (key: string): string => key.slice(key.indexOf("/") + 1);
  return path(prKey) === path(origin);
}
