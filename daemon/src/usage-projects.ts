import { stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname } from "node:path";
import { USAGE_LIMITS, USAGE_PROJECT_BUCKETS, type RepoEntry } from "@seance/shared";
import { canonical, inspectCheckout } from "./gitdir.ts";
import { normalizeOrigin, readOriginUrl, repoSetsEqual } from "./scan.ts";

/**
 * A response's cwd as the project it worked in (DESIGN.md, Daemon, "Token usage"): the repo's cross-machine key
 * (`origin`, as the scan names it), worktrees folded into their repo, so the same repo is one project on every machine.
 * A cwd no repo claims is a bucket, never its path: a worktree's directory is named from its task's prompt.
 */

/** Claude Code's worktrees and the common hand-made spot, both inside the repo they belong to. */
const WORKTREE_TAIL = /\/(?:\.claude\/worktrees|\.worktrees)\/.*$/u;
/** A hand-made worktree beside its repo, `wt-<repo>-<slug>` or `.wt-<repo>-<slug>`. */
const WT_SIBLING = /^\.?wt-([a-z0-9]+)-/u;
/** Scratch places on Linux and macOS (`/private/tmp`, `/var/folders`), plus the process's own `tmpdir()`. */
const TMP_ROOTS = ["/tmp", "/private", "/var/folders"];

const isDir = (path: string): Promise<boolean> =>
  stat(path)
    .then((info) => info.isDirectory())
    .catch(() => false);

const under = (path: string, root: string): boolean => path === root || path.startsWith(`${root}/`);

const fit = (label: string | null | undefined): string | null =>
  label === null || label === undefined || label === "" || label.length > USAGE_LIMITS.project ? null : label;

export interface ProjectPlaces {
  readonly home: string;
  /** The daemon's state dir: the custodian's default round runs there. */
  readonly stateDir: string;
  /** Scratch roots, `(tmp)` when nothing else claims a path; defaults to `TMP_ROOTS` and `tmpdir()`. */
  readonly tmp?: readonly string[];
}

export class ProjectNames {
  readonly #places: ProjectPlaces;
  #repos: readonly RepoEntry[] = [];
  #homes: readonly string[] = [];
  #byCommonDir: Promise<ReadonlyMap<string, string>> | null = null;
  readonly #cache = new Map<string, string>();

  constructor(places: ProjectPlaces) {
    this.#places = places;
  }

  /** The scan set and the exclave roots as they are now; a changed set drops every name resolved against the old. */
  update(repos: readonly RepoEntry[], exclaveRoots: readonly string[]): void {
    if (repoSetsEqual(repos, this.#repos) && exclaveRoots.join("\n") === this.#homes.join("\n")) return;
    this.#repos = repos;
    this.#homes = exclaveRoots;
    this.#byCommonDir = null;
    this.#cache.clear();
  }

  async name(cwd: string | null): Promise<string> {
    if (cwd === null || cwd === "") return USAGE_PROJECT_BUCKETS.unknown;
    const root = cwd.replace(WORKTREE_TAIL, "");
    const cached = this.#cache.get(root);
    if (cached !== undefined) return cached;
    const named = await this.#resolve(root);
    this.#cache.set(root, named);
    return named;
  }

  #labelOf(repo: RepoEntry): string | null {
    return fit(repo.origin ?? repo.name);
  }

  #byPrefix(path: string): string | null {
    let best: RepoEntry | null = null;
    for (const repo of this.#repos) {
      if (under(path, repo.path) && (best === null || repo.path.length > best.path.length)) best = repo;
    }
    return best === null ? null : this.#labelOf(best);
  }

  async #commonDirs(): Promise<ReadonlyMap<string, string>> {
    this.#byCommonDir ??= (async (): Promise<ReadonlyMap<string, string>> => {
      const pairs = await Promise.all(
        this.#repos.map(async (repo): Promise<[string, string] | null> => {
          const checkout = await inspectCheckout(repo.path);
          const label = this.#labelOf(repo);
          return "commonDir" in checkout && label !== null ? [await canonical(checkout.commonDir), label] : null;
        }),
      );
      return new Map(pairs.filter((pair) => pair !== null));
    })();
    return this.#byCommonDir;
  }

  /**
   * The checkout the path sits in, walking up to (never into) the home dir, whose own `.git` would be a dotfiles
   * repo: a clone the scan set holds by its common dir, else the checkout's own origin, else its directory's name.
   */
  async #checkout(path: string): Promise<string | null> {
    const { home } = this.#places;
    for (let dir = path; dir !== home && dirname(dir) !== dir; dir = dirname(dir)) {
      // oxlint-disable-next-line no-await-in-loop -- the nearest checkout wins; each level gates the next
      const checkout = await inspectCheckout(dir);
      if (!("commonDir" in checkout)) continue;
      // oxlint-disable-next-line no-await-in-loop -- once, at the level that holds the checkout
      const commonDir = await canonical(checkout.commonDir);
      // oxlint-disable-next-line no-await-in-loop
      const known = (await this.#commonDirs()).get(commonDir);
      if (known !== undefined) return known;
      // oxlint-disable-next-line no-await-in-loop
      const url = await readOriginUrl(commonDir);
      const origin = url === null ? null : normalizeOrigin(url);
      if (origin !== null) return fit(origin);
      return fit(basename(checkout.kind === "main" ? dir : dirname(commonDir)));
    }
    return null;
  }

  /**
   * A worktree whose directory is gone, matched to the scan-set clone beside it by name: `<repo>-<slug>`, or
   * `wt-<repo>-<slug>` where the clone's name ends in `<repo>`. Every level up to home is tried, since a session's
   * cwd may sit deep inside the worktree.
   */
  #sibling(path: string): string | null {
    const { home } = this.#places;
    for (let dir = path; dir !== home && dirname(dir) !== dir; dir = dirname(dir)) {
      const named = this.#besideClone(dir);
      if (named !== null) return named;
    }
    return null;
  }

  #besideClone(path: string): string | null {
    const parent = dirname(path);
    const dir = basename(path);
    const wt = WT_SIBLING.exec(dir)?.[1];
    let best: RepoEntry | null = null;
    for (const repo of this.#repos) {
      if (dirname(repo.path) !== parent) continue;
      const name = basename(repo.path);
      const matches =
        dir === name || dir.startsWith(`${name}-`) || (wt !== undefined && (name === wt || name.endsWith(`-${wt}`)));
      if (matches && (best === null || name.length > basename(best.path).length)) best = repo;
    }
    return best === null ? null : this.#labelOf(best);
  }

  async #resolve(root: string): Promise<string> {
    const { home, stateDir } = this.#places;
    const real = await canonical(root);
    const known = this.#byPrefix(root) ?? this.#byPrefix(real);
    if (known !== null) return known;
    if (under(real, stateDir) || under(root, stateDir) || root.includes("/.seance-custodian")) {
      return USAGE_PROJECT_BUCKETS.seance;
    }
    const checkout = await this.#checkout(real);
    if (checkout !== null) return checkout;
    // The home dir, an exclave's root, or a directory in home that is no checkout (a workspace, a config dir).
    const homeLike =
      root === home || real === home || this.#homes.includes(real) || (dirname(real) === home && (await isDir(real)));
    if (homeLike) return USAGE_PROJECT_BUCKETS.home;
    const sibling = this.#sibling(root) ?? (real === root ? null : this.#sibling(real));
    if (sibling !== null) return sibling;
    const tmp = this.#places.tmp ?? [...TMP_ROOTS, tmpdir()];
    return tmp.some((scratch) => under(root, scratch)) ? USAGE_PROJECT_BUCKETS.tmp : USAGE_PROJECT_BUCKETS.other;
  }
}
