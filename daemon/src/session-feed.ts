import { nestedClaude } from "./claude-process.ts";
import { log } from "./log.ts";
import { bindPeer, type ListenerSink } from "./messages.ts";
import { peerPidSupported } from "./peer.ts";
import type { BoundPane } from "./session-events.ts";
import { parseSessionFeedFrame, type SessionFeedAck } from "./session-feed-frame.ts";
import type { SessionViews } from "./session-views.ts";

/**
 * `session-feed` (docs/session-events.md SE3, SE5; DESIGN.md "The live session view"): the session-events mod's child
 * learns how many open views its pane has, so the mod sends level-2 events only while someone watches. Bound by peer
 * pid alone, to a live Claude pane with a `claude` above the peer that no other `claude` in the pane started, never by
 * a field; one per pane, a newer bind closing the older. It hands out a number and takes nothing.
 */

export interface SessionFeedsDeps {
  readonly panes: () => Promise<readonly BoundPane[]>;
  readonly views: Pick<SessionViews, "watch">;
  /** The exclaves' config dirs, to tell a nested `claude -p` from the pane's own session (`nestedClaude`). */
  readonly configDirs: () => readonly string[];
  readonly hostNamesPeers?: () => boolean;
}

export interface SessionFeeds {
  readonly listen: (raw: unknown, peer: number | null, sink: ListenerSink) => Promise<void>;
  readonly stop: () => void;
}

export function createSessionFeeds(deps: SessionFeedsDeps): SessionFeeds {
  const hostNamesPeers = deps.hostNamesPeers ?? peerPidSupported;
  /** Pane → its one feed's sink and unwatch. */
  const feeds = new Map<string, { readonly sink: ListenerSink; readonly unwatch: () => void }>();
  let stopped = false;

  const end = (pane: string, sink: ListenerSink): void => {
    const held = feeds.get(pane);
    if (held === undefined || held.sink !== sink) return;
    feeds.delete(pane);
    held.unwatch();
  };

  return {
    listen: async (raw, peer, sink) => {
      const refuse = (code: Extract<SessionFeedAck, { ok: false }>["code"]): void => {
        sink.write(JSON.stringify({ ok: false, code } satisfies SessionFeedAck));
        sink.close();
      };
      if (!parseSessionFeedFrame(raw)) return refuse("invalid");
      if (stopped) return refuse("stopping");
      if (!hostNamesPeers()) return refuse("unsupported");
      const bound = await bindPeer(peer, await deps.panes(), hostNamesPeers);
      // Info, never the frame: a claude outside tmux or in another server is ordinary.
      if (bound === null || bound.pane.agent !== "claude" || bound.session === null) {
        log.info(`local socket: session-feed from pid=${peer ?? "unknown"} matched no Claude pane — refused`);
        return refuse("unbound");
      }
      // A `claude -p` a tool ran loads the pane's mods too: its feed would take the pane's from its own session.
      if (await nestedClaude([...bound.below, bound.pane.pid], deps.configDirs())) {
        log.info(`local socket: session-feed from pid=${peer ?? "unknown"} was started by another claude — refused`);
        return refuse("unbound");
      }
      if (stopped) return refuse("stopping");
      if (sink.gone.aborted) return;
      const pane = bound.pane.id;
      const previous = feeds.get(pane);
      if (previous !== undefined) {
        feeds.delete(pane);
        previous.unwatch();
        previous.sink.close();
      }
      let acked = false;
      const unwatch = deps.views.watch(pane, (viewers) => {
        const line = acked ? { viewers } : ({ ok: true, viewers } satisfies SessionFeedAck);
        acked = true;
        if (!sink.write(JSON.stringify(line))) end(pane, sink);
      });
      feeds.set(pane, { sink, unwatch });
      sink.gone.addEventListener("abort", () => end(pane, sink), { once: true });
    },
    stop: () => {
      stopped = true;
      for (const [pane, held] of [...feeds]) {
        feeds.delete(pane);
        held.unwatch();
        held.sink.close();
      }
    },
  };
}
