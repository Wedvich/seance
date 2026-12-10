import { describe, expect, test } from "bun:test";
import { LONG_PRESS_MS, LONG_PRESS_SLOP_PX, LongPress, type PressTimers } from "../src/long-press.ts";

interface Armed {
  readonly fn: () => void;
  readonly ms: number;
  cleared: boolean;
}

function rig(): {
  readonly press: LongPress<Armed>;
  readonly armed: Armed[];
  readonly opened: () => number;
  readonly matured: () => number;
  readonly fire: () => void;
} {
  const armed: Armed[] = [];
  let opens = 0;
  let matures = 0;
  const timers: PressTimers<Armed> = {
    set: (fn, ms) => {
      const entry = { fn, ms, cleared: false };
      armed.push(entry);
      return entry;
    },
    clear: (entry) => {
      entry.cleared = true;
    },
  };
  const press = new LongPress(
    timers,
    () => (opens += 1),
    () => (matures += 1),
  );
  return {
    press,
    armed,
    opened: () => opens,
    matured: () => matures,
    fire: () => {
      for (const entry of armed) if (!entry.cleared) entry.fn();
    },
  };
}

describe("LongPress", () => {
  test("the timer matures the press without opening; the release opens once and guards the click once", () => {
    const { press, armed, opened, matured, fire } = rig();
    expect(LONG_PRESS_MS).toBe(450);
    press.down(5, 5, true);
    expect(armed).toHaveLength(1);
    expect(armed[0]?.ms).toBe(LONG_PRESS_MS);
    fire();
    expect(matured()).toBe(1);
    expect(opened()).toBe(0);
    press.up();
    expect(opened()).toBe(1);
    expect(press.takeClick()).toBe(true);
    expect(press.takeClick()).toBe(false);
  });

  test("moving within the slop keeps the press, past it cancels", () => {
    const kept = rig();
    kept.press.down(0, 0, true);
    kept.press.move(LONG_PRESS_SLOP_PX, 0);
    kept.fire();
    kept.press.up();
    expect(kept.opened()).toBe(1);

    const moved = rig();
    moved.press.down(0, 0, true);
    moved.press.move(LONG_PRESS_SLOP_PX + 1, 0);
    expect(moved.armed[0]?.cleared).toBe(true);
    moved.fire();
    moved.press.up();
    expect(moved.opened()).toBe(0);
    expect(moved.press.takeClick()).toBe(false);
  });

  test("a cancel, or a release before the timer, opens nothing and leaves no guard", () => {
    const cancelled = rig();
    cancelled.press.down(0, 0, true);
    cancelled.press.cancel();
    cancelled.fire();
    cancelled.press.up();
    expect(cancelled.opened()).toBe(0);
    expect(cancelled.press.takeClick()).toBe(false);

    const tapped = rig();
    tapped.press.down(0, 0, true);
    tapped.press.up();
    tapped.fire();
    expect(tapped.opened()).toBe(0);
    expect(tapped.press.takeClick()).toBe(false);
  });

  test("a contextmenu with a touch pointer down opens on release, guarding the click", () => {
    const { press, opened } = rig();
    press.down(0, 0, true);
    press.menuRequested();
    expect(opened()).toBe(0);
    press.up();
    expect(opened()).toBe(1);
    expect(press.takeClick()).toBe(true);
  });

  test("a contextmenu with no pointer down (keyboard, a mouse-up menu) opens at once and arms no guard", () => {
    const { press, opened } = rig();
    press.menuRequested();
    expect(opened()).toBe(1);
    expect(press.takeClick()).toBe(false);
  });

  test("a mouse press arms no timer; its right-click opens once and leaves no guard", () => {
    const { press, armed, opened } = rig();
    press.down(0, 0, false);
    expect(armed).toHaveLength(0);
    press.menuRequested();
    press.up();
    expect(opened()).toBe(1);
    expect(press.takeClick()).toBe(false);
  });

  test("a key or a new press clears a stale guard", () => {
    const keyed = rig();
    keyed.press.down(0, 0, true);
    keyed.fire();
    keyed.press.up();
    keyed.press.key();
    expect(keyed.press.takeClick()).toBe(false);

    const again = rig();
    again.press.down(0, 0, true);
    again.fire();
    again.press.up();
    again.press.down(0, 0, false);
    expect(again.press.takeClick()).toBe(false);
  });

  test("a press cancelled by a move or scroll ignores the browser's contextmenu until release", () => {
    const { press, opened } = rig();
    press.down(0, 0, true);
    press.move(LONG_PRESS_SLOP_PX + 1, 0);
    press.menuRequested();
    expect(opened()).toBe(0);
    press.up();
    expect(opened()).toBe(0);
    press.menuRequested();
    expect(opened()).toBe(1);

    const scrolled = rig();
    scrolled.press.down(0, 0, true);
    scrolled.press.cancel();
    scrolled.press.menuRequested();
    expect(scrolled.opened()).toBe(0);
  });

  test("pointercancel releases: a later contextmenu opens at once", () => {
    const { press, opened } = rig();
    press.down(0, 0, true);
    press.release();
    press.menuRequested();
    expect(opened()).toBe(1);
  });

  test("a mouse press never released on the row does not block the keyboard menu", () => {
    const { press, opened } = rig();
    press.down(0, 0, false);
    press.key();
    press.menuRequested();
    expect(opened()).toBe(1);
  });
});
