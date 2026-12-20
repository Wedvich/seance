import type { ComponentChildren, JSX } from "preact";
import { useLayoutEffect, useRef, useState } from "preact/hooks";
import { dimSystemBars } from "../theme.ts";
import { StrokeIcon } from "./icons.tsx";

/**
 * Shows and hides the Work screen: a desk's column, the phone's drawer. It leads the header of whatever is
 * leftmost, so it holds one spot whether Work shows or not, and is the settings pill's face, so the
 * header's two ends match. The dot is the header menu's old one: a task
 * needs you, on a screen that is not showing.
 */
export function WorkToggle(props: { shown: boolean; attention: boolean; onToggle: () => void }): JSX.Element {
  const { shown } = props;
  const attention = props.attention && !shown;
  return (
    <button
      type="button"
      className="relay-group work-toggle"
      aria-expanded={shown}
      aria-label={shown ? "Hide Work" : attention ? "Show Work, a queued task needs you" : "Show Work"}
      title={shown ? "Hide Work" : "Show Work"}
      onClick={props.onToggle}
    >
      {/* A window with its side panel marked off. */}
      <span className="relay-cog" aria-hidden="true">
        <StrokeIcon size={20}>
          <rect x="3" y="4" width="18" height="16" rx="3" />
          <path d="M9.5 4v16" />
        </StrokeIcon>
        {attention && <span className="work-toggle-badge dot dot-err" />}
      </span>
    </button>
  );
}

/**
 * The phone's Work screen: a drawer from the left edge, over the screen it was opened on. A modal dialog, so
 * the page behind is inert and Escape, and Android's back, arrive as `cancel`; like Settings' it sends that
 * through the store, and the history pop is what closes it. `open` going false plays the slide out, and
 * the children unmount once it ends.
 */
export function WorkDrawer(props: {
  open: boolean;
  onDismiss: () => void;
  children: () => ComponentChildren;
}): JSX.Element | null {
  const { open, onDismiss } = props;
  const [mounted, setMounted] = useState(open);
  if (open && !mounted) setMounted(true);
  const dialog = useRef<HTMLDialogElement>(null);
  const show = open || mounted;

  useLayoutEffect(() => {
    const node = dialog.current;
    if (!show || node === null) return;
    node.showModal();
    // Before removal, so focus goes back to the toggle that opened it.
    return () => node.close();
  }, [show]);

  // Follows `open`, not `show`: the bars brighten as the slide out starts, with the scrim's fade.
  useLayoutEffect(() => (open ? dimSystemBars() : undefined), [open]);

  if (!show) return null;
  return (
    <dialog
      ref={dialog}
      className={open ? "layer-dialog layer-full drawer" : "layer-dialog layer-full drawer drawer-closing"}
      aria-label="Work"
      onCancel={(event) => {
        event.preventDefault();
        onDismiss();
      }}
    >
      <div className="drawer-scrim" onClick={onDismiss} />
      <aside
        className="screen drawer-panel"
        onAnimationEnd={(event) => {
          // Its own slide out only: a card's animation inside bubbles here too.
          if (!open && event.target === event.currentTarget) setMounted(false);
        }}
      >
        {props.children()}
      </aside>
    </dialog>
  );
}
