export const LONG_PRESS_MS = 450;
export const LONG_PRESS_SLOP_PX = 10;

/** The clock a press runs on: injected so a test fires the timer by hand. */
export interface PressTimers<H> {
  readonly set: (fn: () => void, ms: number) => H;
  readonly clear: (handle: H) => void;
}

/**
 * One row's press, apart from the DOM. The menu opens on release, never while a pointer is down: a native
 * `popover="auto"` is light-dismissed by the `pointerup` of a press that began with no popover open, so a
 * menu shown by the timer (or by a mousedown-time `contextmenu`) would be closed by the very release that
 * follows. The timer only reports that the press matured (`onMature`: feedback), and `up()` opens.
 *
 * The click guard swallows the click that ends a matured touch press, so releasing it never picks the row. It
 * is armed only by a touch or pen press, and cleared by any `down` or key: a mouse right-click or Shift+F10
 * makes no click, so a guard they armed would eat the row's next real one.
 */
export class LongPress<H> {
  readonly #timers: PressTimers<H>;
  readonly #onOpen: () => void;
  readonly #onMature: () => void;
  #timer: H | null = null;
  #origin: { readonly x: number; readonly y: number } | null = null;
  #down = false;
  /** A move past the slop or a scroll ended the press while the pointer is still down. */
  #cancelled = false;
  #touch = false;
  #fired = false;
  #guard = false;

  constructor(timers: PressTimers<H>, onOpen: () => void, onMature: () => void = () => {}) {
    this.#timers = timers;
    this.#onOpen = onOpen;
    this.#onMature = onMature;
  }

  #disarm(): void {
    if (this.#timer !== null) this.#timers.clear(this.#timer);
    this.#timer = null;
    this.#origin = null;
    this.#down = false;
    this.#cancelled = false;
    this.#fired = false;
  }

  /** Any pointer: clears a prior press and the click guard; arms the timer only for touch or pen. */
  down(x: number, y: number, touch: boolean): void {
    this.#disarm();
    this.#guard = false;
    this.#down = true;
    this.#touch = touch;
    this.#origin = { x, y };
    if (!touch) return;
    this.#timer = this.#timers.set(() => {
      this.#timer = null;
      this.#fired = true;
      this.#onMature();
    }, LONG_PRESS_MS);
  }

  move(x: number, y: number): void {
    if (this.#origin === null) return;
    if (Math.hypot(x - this.#origin.x, y - this.#origin.y) > LONG_PRESS_SLOP_PX) this.cancel();
  }

  /**
   * A move past the slop or a scroll: no open from this press. The pointer is still down, so a `contextmenu` the
   * browser sends for it is ignored (opening then would be dismissed by the release that follows).
   */
  cancel(): void {
    const down = this.#down;
    this.#disarm();
    this.#down = down;
    this.#cancelled = down;
  }

  /** `pointercancel` or unmount: the pointer is gone, so nothing is pending. */
  release(): void {
    this.#disarm();
  }

  /** The pointer lifted: a press that matured opens the menu now. */
  up(): void {
    const fired = this.#fired;
    const touch = this.#touch;
    this.#disarm();
    if (!fired) return;
    this.#guard = touch;
    this.#onOpen();
  }

  /** `contextmenu`: with a pointer down, opens on its release; with none (keyboard, a mouse-up menu), at once. */
  menuRequested(): void {
    if (this.#down) {
      if (this.#cancelled) return;
      if (this.#timer !== null) this.#timers.clear(this.#timer);
      this.#timer = null;
      this.#fired = true;
      return;
    }
    this.#onOpen();
  }

  /** True once, only for the click that ends a matured touch press. */
  takeClick(): boolean {
    const held = this.#guard;
    this.#guard = false;
    return held;
  }

  /** Any key on the row clears a stale guard, and a pointer press whose release never reached the row. */
  key(): void {
    this.#guard = false;
    this.#down = false;
    this.#cancelled = false;
  }
}
