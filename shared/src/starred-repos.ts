import {
  APP_ID,
  AT_REST_OPS,
  STARRED_REPOS_KEY,
  type Envelope,
  type RecordUnreadable,
  type StarredReposRecord,
  type StoreRecord,
} from "./types.ts";
import { parseStarredReposRecord } from "./parse.ts";
import { openAtRest, sealAtRest } from "./crypto.ts";

/**
 * The one place a writer builds a record. Null back means it is no record of ours (over the cap, an
 * origin repeated or out of bounds): never sent.
 */
export function starredReposRecord(repos: readonly string[], version: number): StarredReposRecord | null {
  return parseStarredReposRecord({ version, repos });
}

/** `origin` added (when `star` and absent) or removed (when not `star`); the others keep their order. */
export function toggledRepos(repos: readonly string[], origin: string, star: boolean): readonly string[] {
  if (!star) return repos.filter((held) => held !== origin);
  return repos.includes(origin) ? repos : [...repos, origin];
}

/**
 * A `stars:repos` record as the store holds it: op `starred-repos`, sealed to `APP_ID` from its writer.
 * `record.version` must be the version the put will produce, or every reader refuses it.
 */
export function sealStarredReposRecord(key: CryptoKey, from: string, record: StarredReposRecord): Promise<Envelope> {
  return sealAtRest(key, { to: APP_ID, from }, AT_REST_OPS.starredRepos, record);
}

/**
 * The only way into a stored starred-repos record. Kept only when it sits at `stars:repos`, is sealed to
 * the app under op `starred-repos` and its sealed version is the relay's (an older blob put back lands at
 * a higher version, so it reads `version_mismatch`). `from` is not checked: any PSK holder's app may
 * write it, as any may name an account.
 */
export async function openStarredReposRecord(
  key: CryptoKey,
  stored: StoreRecord,
): Promise<StarredReposRecord | RecordUnreadable> {
  if (stored.key !== STARRED_REPOS_KEY) return "key_mismatch";
  if (stored.env.to !== APP_ID) return "unopenable";
  let payload: unknown;
  try {
    payload = (await openAtRest(key, stored.env, AT_REST_OPS.starredRepos)).payload;
  } catch {
    return "unopenable";
  }
  const record = parseStarredReposRecord(payload);
  if (record === null) return "malformed";
  if (record.version !== stored.version) return "version_mismatch";
  return record;
}
