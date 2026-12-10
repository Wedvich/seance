import type { JSX } from "preact";
import { memo } from "preact/compat";
import { sameMoment, sameSummary, type DecisionLine, type DecisionSummary } from "../decision-view.ts";
import type { Moment } from "../timed.ts";
import { Time, TimedText } from "./timed.tsx";

/** One candidate's row, as the card lists it; the Queue menu's preview reuses it. */
export function DecisionLineItem(props: { line: DecisionLine; quota: boolean }): JSX.Element {
  const { line, quota } = props;
  const lead = line.outcome === "chosen" ? "Chose" : line.outcome === "scored" ? "Passed over" : "Rejected";
  return (
    <li className={`decision-line decision-${line.outcome}`}>
      <span className="decision-where">
        <span className="decision-lead">{lead}</span> {line.where}
      </span>
      <span className="decision-why">{line.why}</span>
      {quota && line.quota !== null && (
        <span className="decision-quota">
          <TimedText line={line.quota} />
        </span>
      )}
    </li>
  );
}

interface DecisionCardProps {
  summary: DecisionSummary;
  title: string;
  quota: boolean;
  /** How long ago the decision was made, for a card that can outlive the fleet it read. */
  age?: Moment;
}

function DecisionCardView(props: DecisionCardProps): JSX.Element {
  const { summary, title, quota, age } = props;
  const others = summary.others.length + (summary.omitted?.count ?? 0);
  return (
    <section className="decision card" aria-label={title}>
      <span className="label">
        {title}
        {age !== undefined && (
          <span className="decision-age">
            {" "}
            · decided <Time moment={age} />
          </span>
        )}
      </span>
      <p className="decision-headline">{summary.headline}</p>
      {summary.chosen !== null && (
        <ul className="decision-lines">
          <DecisionLineItem line={summary.chosen} quota={quota} />
        </ul>
      )}
      {others > 0 && (
        <details className="decision-others" open={summary.chosen === null}>
          <summary>
            {others} other {others === 1 ? "candidate" : "candidates"}
          </summary>
          <ul className="decision-lines">
            {summary.others.map((line) => (
              <DecisionLineItem key={line.id} line={line} quota={quota} />
            ))}
            {summary.omitted !== null && <li className="decision-omitted">{summary.omitted.text}</li>}
          </ul>
        </details>
      )}
    </section>
  );
}

/**
 * The record's "chose X because …, rejected Y because …", one row per
 * candidate. Losers sit behind a disclosure: the winner is the answer, the
 * rest is the explanation someone asks for. `quota` adds the reading each
 * candidate was judged on — the placed task's record shows it; the form's
 * preview, read before anything is queued, leaves it out.
 *
 * Memoized on what it shows: the app re-derives the summary as a new object on
 * every state change (a keystroke in the prompt), so identity would never hold.
 */
export const DecisionCard = memo(
  DecisionCardView,
  (a: DecisionCardProps, b: DecisionCardProps) =>
    a.title === b.title && a.quota === b.quota && sameMoment(a.age, b.age) && sameSummary(a.summary, b.summary),
);
