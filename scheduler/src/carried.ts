import { isOpenPr, primaryPr, prInRepo, prRepoKey, taskPrs, type Task } from "@seance/shared";

/** An open PR of the task in another repo, as its record holds it: the repo's origin key and the URL. */
export interface OtherPr {
  readonly repo: string;
  readonly url: string;
}

/**
 * A task's PRs split by repo (DESIGN.md, "Carried branches"): `own`, the PR the task's own branch is checked against
 * (the primary among those in `spec.repo`, or any URL that names no GitHub repo, as before), and `others`, the PRs in
 * other repos still open (`isOpenPr`), and a successor's `spec.carried` PRs, each needing a carried branch. A task with no PR elsewhere keeps `prUrl` as its own, so
 * a single-repo pass reads exactly what it did.
 */
export function splitPrs(task: Pick<Task, "prUrl" | "prs" | "spec">): {
  readonly own: string | undefined;
  readonly others: readonly OtherPr[];
} {
  const prs = taskPrs(task);
  const others: OtherPr[] = [];
  const own = prs.filter((pr) => {
    const repo = prRepoKey(pr.url);
    if (repo === null || prInRepo(repo, task.spec.repo)) return true;
    if (isOpenPr(pr)) others.push({ repo, url: pr.url });
    return false;
  });
  // A successor's carried PRs are its predecessor's: still to cover, though its own session never reported them.
  for (const carried of task.spec.carried ?? []) {
    const url = carried.pr;
    if (url === undefined || prs.some((pr) => pr.url === url)) continue;
    const repo = prRepoKey(url);
    if (repo !== null && !prInRepo(repo, task.spec.repo)) others.push({ repo, url });
  }
  if (others.length === 0 && own.length === prs.length) return { own: task.prUrl, others };
  // A merged own PR is that part landed while another repo's is still open: no own PR to check against.
  return { own: primaryPr(own.filter((pr) => pr.merged !== true)), others };
}

/**
 * The repos a pass of `task` would carry a branch of, from its open PRs elsewhere and its own PR-less carried
 * branches (a leader-driven pass carries those on): what routing must find clones of.
 */
export function carriedRepos(task: Pick<Task, "prUrl" | "prs" | "spec">): readonly string[] {
  const prless = (task.spec.carried ?? []).filter((c) => c.pr === undefined).map((c) => c.repo);
  return [...new Set([...splitPrs(task).others.map((pr) => pr.repo), ...prless])];
}
