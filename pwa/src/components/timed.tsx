import type { JSX } from "preact";
import { useEffect, useRef } from "preact/hooks";
import { formatStamp, isMoment, type Moment, type Timed } from "../timed.ts";
import { AgentLogo } from "./icons.tsx";
import { hideTip, showTip } from "../tooltip.ts";

/** A relative time that shows its full timestamp on hover. */
export function Time(props: { moment: Moment }): JSX.Element {
  const { moment } = props;
  const node = useRef<HTMLTimeElement>(null);
  // A row that leaves while hovered gets no pointerleave to take its tip down.
  useEffect(
    () => () => {
      if (node.current !== null) hideTip(node.current);
    },
    [],
  );
  return (
    <time
      ref={node}
      className="reltime"
      dateTime={new Date(moment.at).toISOString()}
      // Mouse only: a touch has no hover, and its tap belongs to whatever row the time sits in.
      onPointerEnter={(event) => {
        if (event.pointerType === "mouse") showTip(event.currentTarget, formatStamp(moment.at));
      }}
      onPointerLeave={(event) => hideTip(event.currentTarget)}
    >
      {moment.text}
    </time>
  );
}

export function TimedText(props: { line: Timed }): JSX.Element {
  return (
    <>
      {props.line.map((part) => {
        if (typeof part === "string") return part;
        if (isMoment(part)) return <Time key={part.at} moment={part} />;
        return (
          <span key={`account:${part.text}`} className="timed-account">
            <AgentLogo kind={part.agent.kind} name={part.agent.name} size={11} className="timed-account-logo" />
            {part.text}
          </span>
        );
      })}
    </>
  );
}
