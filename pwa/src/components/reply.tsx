import { MESSAGE_PUSH_MAX, REPLAY_RETAIN_MS } from "@seance/shared";
import type { JSX } from "preact";
import { useEffect, useId, useRef, useState } from "preact/hooks";
import { clearReplyDraft, readReplyDraft, writeReplyDraft } from "../reply-draft.ts";
import { replyBytes, replyFits, waitingSentence, type ReplyOutcome, type ReplyTarget } from "../reply-view.ts";
import { Sheet } from "./sheet.tsx";
import { TimedText } from "./timed.tsx";

/** What a reply carries: said under the field, since the session reads it as the owner typing (Q1). */
const AUTHORITY_HINT = "Read as you typing it, with your full authority, approvals included.";
const OFFLINE_HINT = "Not connected: the draft is kept here until you can send it.";

interface Unanswered {
  readonly id: string;
  readonly text: string;
  readonly at: number;
}

/**
 * The last press per target that got no answer: a resend of the same text inside the daemon's replay window reuses its
 * id. Outside the sheet, since "May have landed" sends the owner to check the session, which closes it.
 */
const unanswered = new Map<string, Unanswered>();

function holdUnanswered(key: string, press: Unanswered): void {
  for (const [k, held] of unanswered) {
    if (press.at - held.at >= REPLAY_RETAIN_MS) unanswered.delete(k);
  }
  unanswered.set(key, press);
}

/**
 * The owner's reply to one live session (docs/pwa-reply.md, "PWA surfaces"): a composer, the session's machine and
 * account, and before the press the dialog a reply would wait behind. The text is kept as a draft per target until it
 * lands; Send is always a press while connected, never automatic. A session that ended offers the task carrying its
 * work, which the owner picks and sends to with another press.
 */
export function ReplySheet(props: ReplyComposerProps & { onClose: () => void }): JSX.Element {
  return (
    <Sheet title="Reply" variant="dialog" onClose={props.onClose}>
      <ReplyComposer {...props} focus />
    </Sheet>
  );
}

export interface ReplyComposerProps {
  /** The target as the screen reads it now (`sendable` live), or as it was when the row left the list. */
  target: ReplyTarget;
  /** The Reply target of a task's row now, for the offer to send to the task carrying an ended one's work. */
  replyOfTask: (taskId: string) => ReplyTarget | null;
  onSend: (target: ReplyTarget, id: string, text: string) => Promise<ReplyOutcome>;
  /** Moves the composer to another target; the text goes with it, as that target's draft. */
  onRetarget: (target: ReplyTarget) => void;
  /** Cancel, then Done once a reply landed; none where the composer is a panel's footer, which closes itself. */
  onClose?: () => void;
  /** Takes the focus when it shows, and back after a send: a sheet's, not a panel footer's. */
  focus?: boolean;
}

/**
 * The composer itself, in the Reply sheet or the live view's footer (docs/session-view.md D7): the same draft, send and
 * outcomes either way.
 */
export function ReplyComposer(props: ReplyComposerProps): JSX.Element {
  const { target, onSend, onClose } = props;
  const focus = props.focus === true;
  const [text, setText] = useState(() => readReplyDraft(target.key));
  const [sending, setSending] = useState(false);
  const [outcome, setOutcome] = useState<ReplyOutcome | null>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const inputId = useId();
  const outcomeId = useId();
  const bytes = replyBytes(text);
  const tooLong = bytes > MESSAGE_PUSH_MAX;
  // An effect, not a layout effect: `Sheet` focuses its panel in one, after its children's.
  useEffect(() => {
    if (focus && !sending) input.current?.focus();
  }, [focus, sending]);

  const edit = (next: string): void => {
    setText(next);
    writeReplyDraft(target.key, next);
  };

  const send = (): void => {
    if (sending || !target.sendable || !replyFits(text)) return;
    const held = unanswered.get(target.key);
    const id =
      held !== undefined && held.text === text && Date.now() - held.at < REPLAY_RETAIN_MS
        ? held.id
        : crypto.randomUUID();
    setSending(true);
    setOutcome(null);
    void onSend(target, id, text).then((answer) => {
      setSending(false);
      setOutcome(answer);
      // An attempt that never left says nothing about the one before it, which keeps its id.
      if (answer.mayHaveLanded) holdUnanswered(target.key, { id, text, at: held?.id === id ? held.at : Date.now() });
      else if (!answer.unsent) unanswered.delete(target.key);
      if (!answer.ok) return;
      clearReplyDraft(target.key);
      setText("");
    });
  };

  const carrying = outcome?.carrying ?? null;
  const next = carrying === null ? null : props.replyOfTask(carrying.taskId);
  const retarget = (to: ReplyTarget): void => {
    writeReplyDraft(to.key, text);
    props.onRetarget(to);
  };

  return (
    <form
      className="rename"
      onSubmit={(event) => {
        event.preventDefault();
        send();
      }}
    >
      <p className="rename-account">
        {target.name} · {target.machine}
        {target.account !== null && (
          <>
            {" · "}
            <TimedText line={[target.account]} />
          </>
        )}
      </p>
      {target.waiting !== null && <p className="reply-waiting">{waitingSentence(target, target.waiting)}</p>}
      <label className="rename-label" htmlFor={inputId}>
        Your reply
      </label>
      <textarea
        ref={input}
        id={inputId}
        className="rename-input reply-input"
        rows={5}
        value={text}
        disabled={sending}
        aria-invalid={tooLong}
        aria-describedby={outcome === null ? undefined : outcomeId}
        onInput={(event) => edit(event.currentTarget.value)}
      />
      <p className="rename-hint">
        <span>
          {tooLong
            ? `Too long: at most ${MESSAGE_PUSH_MAX / 1024} KiB, which non-ASCII characters use up faster.`
            : target.sendable
              ? AUTHORITY_HINT
              : OFFLINE_HINT}
        </span>
        <span className="rename-count">
          {(bytes / 1024).toFixed(1)}/{MESSAGE_PUSH_MAX / 1024} KiB
        </span>
      </p>
      {outcome !== null && (
        <p
          id={outcomeId}
          className={outcome.ok ? "reply-outcome" : "rename-error"}
          role={outcome.ok ? "status" : "alert"}
        >
          {outcome.text}
          {outcome.ended && carrying !== null && next === null && (
            <> Its work carries on in “{carrying.name}”, which can't take a reply yet.</>
          )}
        </p>
      )}
      {next !== null && carrying !== null && (
        <button type="button" className="quiet reply-carrying" onClick={() => retarget(next)}>
          Send to the task carrying it now: “{carrying.name}” on {next.machine}
        </button>
      )}
      <div className="rename-actions">
        {onClose !== undefined && (
          <button type="button" className="quiet" onClick={onClose}>
            {outcome?.ok === true ? "Done" : "Cancel"}
          </button>
        )}
        <button type="submit" className="primary" disabled={sending || !target.sendable || !replyFits(text)}>
          {sending ? "Sending…" : "Send"}
        </button>
      </div>
    </form>
  );
}
