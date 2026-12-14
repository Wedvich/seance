/**
 * The on-screen keyboard, as far as layout can see it. index.html asks for `interactive-widget=resizes-content`, so
 * Chrome and Firefox on Android shrink the layout viewport for the keyboard instead of covering the page; a shrink
 * that large at an unchanged width, with a text field focused on a touch screen, is the keyboard. iOS ignores that
 * setting and only shrinks the visual viewport, which the sheet tracks itself (`viewportInsets`).
 *
 * Read on resize only, never on focus: a tap on a control below the prompt moves focus before its click lands, and a
 * layout that changed on that focus would move the control out from under the finger.
 */

import { isKeyboardUp } from "./viewport.ts";

let seenWidth = -1;
let tallest = 0;

/** Updated from the current layout on every read, so callers need not run after the tracker's own resize handler. */
function measure(): { readonly height: number; readonly tallest: number } {
  const root = document.documentElement;
  const height = root.clientHeight;
  // A rotation or a resized window starts over: the other orientation's height says nothing about this one.
  if (root.clientWidth !== seenWidth) {
    seenWidth = root.clientWidth;
    tallest = height;
  }
  tallest = Math.max(tallest, height);
  return { height, tallest };
}

function editing(): boolean {
  const active = document.activeElement;
  if (active instanceof HTMLTextAreaElement) return true;
  if (active instanceof HTMLInputElement) return !["button", "checkbox", "radio", "submit"].includes(active.type);
  return active instanceof HTMLElement && active.isContentEditable;
}

export function keyboardUp(): boolean {
  return isKeyboardUp({ ...measure(), coarse: window.matchMedia("(pointer: coarse)").matches, editing: editing() });
}

/** The layout viewport's height with the keyboard down, for a size that must not lock to the squeezed one. */
export function unsqueezedHeight(): number {
  const seen = measure();
  return keyboardUp() ? seen.tallest : seen.height;
}

/** Mirrors `keyboardUp` onto `<html data-keyboard>` for CSS. Call once at boot, before the keyboard can be up. */
export function trackKeyboard(): void {
  const apply = (): void => {
    if (keyboardUp()) document.documentElement.dataset.keyboard = "";
    else delete document.documentElement.dataset.keyboard;
  };
  apply();
  window.addEventListener("resize", apply);
}
