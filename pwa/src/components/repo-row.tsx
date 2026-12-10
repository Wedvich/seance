import type { ButtonHTMLAttributes, JSX } from "preact";
import { useEffect, useRef } from "preact/hooks";
import { LongPress } from "../long-press.ts";
import type { MatchSplit } from "../sheet-filter.ts";
import type { RepoRow as RepoRowModel } from "../view.ts";

export function StarIcon(props: { filled: boolean; size: number }): JSX.Element {
  return (
    <svg
      viewBox="0 0 24 24"
      width={props.size}
      height={props.size}
      fill={props.filled ? "currentColor" : "none"}
      stroke="currentColor"
      stroke-width="1.8"
      stroke-linejoin="round"
      aria-hidden="true"
    >
      <path d="M12 3.5l2.6 5.5 6 .8-4.4 4.2 1.1 6-5.3-2.9-5.3 2.9 1.1-6L3.4 9.8l6-.8z" />
    </svg>
  );
}

/**
 * One row of the Repository sheet. Where the relay offers starred repos it gains a star marker, a star
 * button laid over the row in the marker's place, before the check (hover devices; clipped but focusable
 * elsewhere), and a long-press or right-click menu, opened by `onMenu`; where it does not, it renders
 * exactly what `SheetItem` does.
 */
export function RepoRow(props: {
  row: RepoRowModel;
  match: MatchSplit | null;
  offered: boolean;
  onPick: () => void;
  onToggle: () => void;
  onMenu: (anchor: HTMLElement) => void;
}): JSX.Element {
  const { row, match, offered, onPick, onToggle } = props;
  const latest = useRef(props);
  latest.current = props;
  const button = useRef<HTMLButtonElement>(null);
  const removeScroll = useRef<(() => void) | null>(null);
  const press = useRef<LongPress<ReturnType<typeof setTimeout>> | null>(null);
  press.current ??= new LongPress(
    { set: (fn, ms) => setTimeout(fn, ms), clear: (handle) => clearTimeout(handle) },
    () => {
      if (button.current === null) return;
      delete button.current.dataset["pressed"];
      latest.current.onMenu(button.current);
    },
    () => {
      if (button.current !== null) button.current.dataset["pressed"] = "";
      navigator.vibrate?.(10);
    },
  );

  const endPress = (): void => {
    removeScroll.current?.();
    removeScroll.current = null;
    if (button.current !== null) delete button.current.dataset["pressed"];
  };
  useEffect(
    () => () => {
      press.current?.release();
      endPress();
    },
    [],
  );

  const classes = ["sheet-item"];
  if (row.selected) classes.push("sheet-item-selected");
  const handlers: ButtonHTMLAttributes<HTMLButtonElement> = offered
    ? {
        onPointerDown: (event) => {
          endPress();
          press.current?.down(event.clientX, event.clientY, event.pointerType !== "mouse");
          if (event.pointerType === "mouse") return;
          const cancel = (): void => {
            press.current?.cancel();
            endPress();
          };
          window.addEventListener("scroll", cancel, { capture: true, passive: true, once: true });
          removeScroll.current = () => window.removeEventListener("scroll", cancel, { capture: true });
        },
        onPointerMove: (event) => press.current?.move(event.clientX, event.clientY),
        onPointerUp: () => {
          endPress();
          press.current?.up();
        },
        onPointerCancel: () => {
          press.current?.release();
          endPress();
        },
        onContextMenu: (event) => {
          event.preventDefault();
          press.current?.menuRequested();
        },
        onKeyDown: () => press.current?.key(),
        onClick: (event) => {
          if (press.current?.takeClick() === true) {
            event.preventDefault();
            return;
          }
          onPick();
        },
      }
    : { onClick: onPick };

  const item = (
    <button ref={button} type="button" className={classes.join(" ")} aria-current={row.selected} {...handlers}>
      <span className="sheet-item-text">
        <span className="sheet-item-label sheet-item-mono">
          {match === null ? (
            row.label
          ) : (
            <>
              {match.before}
              <mark className="sheet-item-hit">{match.hit}</mark>
              {match.after}
            </>
          )}
        </span>
        {row.sub !== null && <span className="sheet-item-sub">{row.sub}</span>}
      </span>
      {offered && (
        <span
          className={row.starred ? "sheet-item-star-mark" : "sheet-item-star-mark sheet-item-star-mark-empty"}
          aria-hidden="true"
        >
          {row.starred && <StarIcon filled size={14} />}
        </span>
      )}
      {row.selected && (
        <span className="sheet-check" aria-hidden="true">
          ✓
        </span>
      )}
    </button>
  );

  if (!offered) return item;
  return (
    <div className="sheet-item-row sheet-item-starrable">
      {item}
      {/* Lays the star button over the mark's slot: a hidden copy of the check takes the check's width. */}
      <span className="sheet-item-star-slot">
        <button
          type="button"
          className="sheet-item-star"
          aria-pressed={row.starred}
          aria-label={`Star ${row.label}`}
          title={row.starred ? "Unstar" : "Star"}
          onClick={onToggle}
        >
          <StarIcon filled={row.starred} size={14} />
        </button>
        {row.selected && (
          <span className="sheet-check sheet-item-star-ghost" aria-hidden="true">
            ✓
          </span>
        )}
      </span>
    </div>
  );
}
