import type { SessionDigest, SessionViewEvent, SessionViewOp, SessionViewResponse, ToolClass } from "@seance/shared";
import type { JSX } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { liveSideFacts, STEP_MARKS, STEP_STATUS_WORDS, TOOL_STATUS_WORDS } from "../session-digest-view.ts";
import { ViewLease } from "../session-view-lease.ts";
import {
  applyEvents,
  reopened,
  startTimeline,
  toolDuration,
  waitingLine,
  type Timeline,
  type TurnItem,
} from "../session-view-timeline.ts";
import type { ReplyOutcome, ReplyTarget } from "../reply-view.ts";
import { plain, type Timed } from "../timed.ts";
import type { SessionDigestTarget } from "../work-view.ts";
import { ReplyComposer } from "./reply.tsx";
import { Sheet } from "./sheet.tsx";
import { TimedText } from "./timed.tsx";

/** The store's `sessionView` and `onSessionView`, which the panel's lease and stream go through. */
export interface SessionViewChannel {
  readonly request: (
    target: SessionDigestTarget,
    op: SessionViewOp,
    lease: string,
  ) => Promise<SessionViewResponse | null>;
  readonly listen: (
    target: SessionDigestTarget,
    lease: string,
    listener: (event: SessionViewEvent) => void,
  ) => () => void;
}

/** What the panel heads with: the card's own words for the session, its lines said one after another. */
export interface SessionViewHead {
  readonly target: SessionDigestTarget;
  readonly name: string;
  readonly lines: readonly Timed[];
}

const CLASS_MARKS: Record<ToolClass, string> = {
  shell: "$",
  edit: "✎",
  read: "▤",
  search: "⌕",
  web: "◍",
  agent: "◇",
  mcp: "⧉",
  other: "·",
};

/** Past this many characters an answer or prompt folds, its start shown. */
const FOLD_CHARS = 600;

/** A random lease id the daemon's `LEASE_ID` takes. */
function newLease(): string {
  return crypto.randomUUID().replaceAll("-", "");
}

/**
 * One session's live view (docs/session-view.md V2b): its digest from the opening, then its turns as the stream brings
 * them, and the reply composer in the footer where the session takes one (D7). The timeline lives in this component's
 * state alone, never in storage, and goes when the panel closes (D4, "Nothing kept"). Text renders as text (D5).
 */
export function SessionViewSheet(props: {
  head: SessionViewHead;
  channel: SessionViewChannel;
  /** The session's Reply target now; null where it takes none, and the footer shows nothing. */
  reply: ReplyTarget | null;
  replyOfTask: (taskId: string) => ReplyTarget | null;
  onReply: (target: ReplyTarget, id: string, text: string) => Promise<ReplyOutcome>;
  onRetarget: (target: ReplyTarget) => void;
  onClose: () => void;
}): JSX.Element {
  const { head, channel } = props;
  const { deviceId, pane } = head.target;
  const [timeline, setTimeline] = useState<Timeline | null>(null);
  const [digest, setDigest] = useState<SessionDigest | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const end = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const target: SessionDigestTarget = { deviceId, pane };
    const lease = newLease();
    // Batches that land before an opening's answer, kept until it says where the stream picks up. Every opening, a
    // reopening too: the daemon can flush a fresh lease's first batch before its answer to `open` arrives.
    let early: SessionViewEvent[] = [];
    let started = false;
    const stopListening = channel.listen(target, lease, (event) => {
      if (!started) {
        early.push(event);
        return;
      }
      setTimeline((now) => (now === null ? now : applyEvents(now, event.events)));
    });
    const control = new ViewLease({
      lease,
      request: (op, id) => {
        if (op === "open") {
          started = false;
          early = [];
        }
        return channel.request(target, op, id);
      },
      every: (ms, fn) => {
        const timer = setInterval(fn, ms);
        return () => clearInterval(timer);
      },
      onOpened: (seq, sessionDigest) => {
        setFailure(null);
        if (sessionDigest !== null) setDigest(sessionDigest);
        const held = early;
        early = [];
        started = true;
        setTimeline((now) =>
          held.reduce(
            (line, event) => applyEvents(line, event.events),
            now === null ? startTimeline(seq) : reopened(now, seq),
          ),
        );
      },
      onFailed: setFailure,
    });
    const visibility = (): void => {
      if (document.visibilityState === "visible") control.show();
      else control.hide();
    };
    visibility();
    document.addEventListener("visibilitychange", visibility);
    return () => {
      document.removeEventListener("visibilitychange", visibility);
      control.hide();
      stopListening();
    };
    // One lease per pane: the head's other words change as the card does, the lease does not.
  }, [channel, deviceId, pane]);

  // The newest turn in view as it grows, as a chat scrolls.
  const items = timeline?.items ?? [];
  const lastKey = items.at(-1)?.key;
  useEffect(() => {
    end.current?.scrollIntoView({ block: "end" });
  }, [lastKey, items.length]);

  const facts = liveSideFacts(digest, timeline?.plan ?? null, Date.now());

  return (
    <Sheet
      title={head.name}
      variant="dialog"
      onClose={props.onClose}
      footer={
        props.reply === null ? undefined : (
          <div className="session-view-footer">
            <ReplyComposer
              key={props.reply.key}
              target={props.reply}
              replyOfTask={props.replyOfTask}
              onSend={props.onReply}
              onRetarget={props.onRetarget}
            />
          </div>
        )
      }
    >
      <div className="session-view">
        {head.lines.map((line) => (
          <p key={plain(line)} className="session-view-head">
            <TimedText line={line} />
          </p>
        ))}
        {failure !== null && (
          <p className="rename-error" role="alert">
            {failure}
          </p>
        )}
        {facts !== null && facts.kind === "shown" && !facts.empty && (
          <details className="session-tags session-progress" open={facts.steps.length > 0}>
            <summary>Progress</summary>
            {facts.steps.length > 0 && (
              <ol className="session-progress-plan">
                {facts.steps.map((step) => (
                  <li key={step.key} className={`session-progress-step session-progress-${step.status}`}>
                    <span className="session-progress-mark" aria-hidden="true">
                      {STEP_MARKS[step.status]}
                    </span>
                    <span className="sr-only">{STEP_STATUS_WORDS[step.status]}: </span>
                    <span className="session-progress-text">{step.text}</span>
                  </li>
                ))}
              </ol>
            )}
            {facts.stepsCut !== null && <p className="session-progress-line">{facts.stepsCut}</p>}
            {facts.git !== null && <p className="session-progress-line">{facts.git}</p>}
            {facts.background !== null && <p className="session-progress-line">{facts.background}</p>}
          </details>
        )}
        <div className="session-view-timeline" aria-live="polite">
          {timeline === null && failure === null && <p className="session-progress-line">Opening…</p>}
          {timeline !== null && items.length === 0 && (
            <p className="session-progress-line">Watching: what the session does next shows here</p>
          )}
          {items.map((item, index) =>
            item.kind === "gap" ? (
              <p key={item.key} className="session-view-gap">
                Events skipped
              </p>
            ) : (
              <Turn key={item.key} turn={item} newest={index === items.length - 1} />
            ),
          )}
          <div ref={end} />
        </div>
      </div>
    </Sheet>
  );
}

/** Long text folded to its start, the rest a press away; always text, never markup. */
function Folded(props: { text: string; className: string }): JSX.Element {
  const { text, className } = props;
  if (text.length <= FOLD_CHARS) return <p className={className}>{text}</p>;
  return (
    <details className={className}>
      <summary>{`${text.slice(0, FOLD_CHARS).trimEnd()}…`}</summary>
      {text}
    </details>
  );
}

/**
 * One turn. `newest` is false for a turn something came after (a gap, a later turn): one still running there had its
 * end among the events skipped, so it says neither "Answer at turn end" nor a wait it may no longer be in.
 */
function Turn(props: { turn: TurnItem; newest: boolean }): JSX.Element {
  const { turn, newest } = props;
  return (
    <section className="session-view-turn">
      {turn.user !== null && <Folded text={turn.user} className="session-view-user" />}
      {turn.tools.length > 0 && (
        <ul className="session-view-tools">
          {turn.tools.map((row) => {
            const duration = toolDuration(row);
            return (
              <li key={row.id} className={`session-view-tool session-view-tool-${row.status}`}>
                <span className="session-view-tool-mark" aria-hidden="true">
                  {CLASS_MARKS[row.class]}
                </span>
                <span className="session-view-tool-text">{row.summary ?? row.name}</span>
                <span className="session-view-tool-meta">
                  {TOOL_STATUS_WORDS[row.status]}
                  {duration === null ? "" : ` · ${duration}`}
                </span>
              </li>
            );
          })}
        </ul>
      )}
      {turn.planChanges > 0 && (
        <p className="session-view-note">
          {turn.planChanges === 1 ? "Plan updated" : `Plan updated ${turn.planChanges}×`}
        </p>
      )}
      {newest && turn.waiting !== null && <p className="session-view-waiting">{waitingLine(turn.waiting)}</p>}
      {turn.answer !== null ? (
        <Folded text={turn.answer} className="session-view-answer" />
      ) : (
        newest && turn.status === "running" && <p className="session-view-note">Answer at turn end</p>
      )}
      {turn.status === "interrupted" && <p className="session-view-note">Interrupted</p>}
      {turn.status === "failed" && <p className="session-view-note">Ended without an answer</p>}
    </section>
  );
}
