import { describe, expect, test } from "bun:test";
import { anchoredLeft, menuDirection, menuPlacement, menuRoom, restingRect } from "../src/menu-placement.ts";

const viewport = { width: 400, height: 800 };

describe("menuPlacement", () => {
  test("down: 6px under the anchor, right edges aligned", () => {
    expect(menuPlacement("down", { top: 10, bottom: 54, right: 384 }, viewport)).toEqual({
      top: 60,
      bottom: null,
      right: 16,
    });
  });

  test("up: 6px above the anchor, pinned from the viewport's bottom", () => {
    expect(menuPlacement("up", { top: 720, bottom: 772, right: 384 }, viewport)).toEqual({
      top: null,
      bottom: 86,
      right: 16,
    });
  });

  test("an anchor flush with the viewport's right edge pins the menu at 0", () => {
    expect(menuPlacement("down", { top: 0, bottom: 44, right: 400 }, viewport).right).toBe(0);
    expect(menuPlacement("up", { top: 756, bottom: 800, right: 400 }, viewport).right).toBe(0);
  });

  test("a mid-screen anchor: down pins by top only, up by bottom only", () => {
    const anchor = { top: 380, bottom: 424, right: 200 };
    expect(menuPlacement("down", anchor, viewport)).toEqual({ top: 430, bottom: null, right: 200 });
    expect(menuPlacement("up", anchor, viewport)).toEqual({ top: null, bottom: 426, right: 200 });
  });
});

describe("menuDirection", () => {
  const panel = 230;

  test("fits below: down", () => {
    expect(menuDirection("down", { top: 10, bottom: 54 }, viewport, panel)).toBe("down");
  });

  test("doesn't fit below but fits above: up", () => {
    expect(menuDirection("down", { top: 600, bottom: 644 + 100 }, viewport, panel)).toBe("up");
  });

  test("fits neither: whichever side has more room", () => {
    const short = { height: 300 };
    expect(menuDirection("down", { top: 200, bottom: 244 }, short, panel)).toBe("up");
    expect(menuDirection("down", { top: 60, bottom: 104 }, short, panel)).toBe("down");
  });

  test("an up request stays up even where it overruns the top", () => {
    expect(menuDirection("up", { top: 20, bottom: 64 }, viewport, panel)).toBe("up");
  });
});

describe("menuRoom", () => {
  test("is the room menuDirection weighs on the side used, never negative", () => {
    const short = { height: 640 };
    expect(menuRoom("down", { top: 260, bottom: 301 }, short)).toBe(333);
    expect(menuRoom("up", { top: 320, bottom: 361 }, short)).toBe(314);
    expect(menuRoom("up", { top: 2, bottom: 40 }, short)).toBe(0);
    expect(menuRoom("down", { top: 600, bottom: 640 }, short)).toBe(0);
  });
});

describe("anchoredLeft", () => {
  test("a panel that fits keeps the anchor's left edge", () => {
    expect(anchoredLeft(100, 200, 400)).toBe(100);
  });

  test("a panel that would run off the right slides left to the margin", () => {
    expect(anchoredLeft(300, 200, 400)).toBe(192);
  });

  test("a panel wider than the viewport stays at the left margin", () => {
    expect(anchoredLeft(100, 500, 400)).toBe(8);
    expect(anchoredLeft(0, 100, 400)).toBe(8);
  });
});

describe("restingRect", () => {
  const identity = { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };
  // A 300x100 tile laid out at (100, 400), pressed: scale(0.98) about its centre.
  const pressed = { top: 401, left: 103, width: 294, height: 98 };

  test("a press-scaled opener measures as its laid-out box", () => {
    expect(restingRect(pressed, { ...identity, a: 0.98, d: 0.98, originX: 150, originY: 50 })).toEqual({
      top: 400,
      bottom: 500,
      left: 100,
      right: 400,
      width: 300,
      height: 100,
    });
  });

  test("mid-transition and settled read the same", () => {
    const at = (s: number): ReturnType<typeof restingRect> =>
      restingRect(
        { top: 400 + 50 * (1 - s), left: 100 + 150 * (1 - s), width: 300 * s, height: 100 * s },
        { ...identity, a: s, d: s, originX: 150, originY: 50 },
      );
    const settled = at(1);
    for (const s of [0.98, 0.99, 0.995]) {
      const mid = at(s);
      expect(mid.left).toBeCloseTo(settled.left, 9);
      expect(mid.top).toBeCloseTo(settled.top, 9);
      expect(mid.width).toBeCloseTo(settled.width, 9);
      expect(mid.bottom).toBeCloseTo(settled.bottom, 9);
    }
  });

  test("a translate and an off-centre origin are undone", () => {
    // scale(0.5) about the top-left corner, then 10px right and 20px down.
    expect(
      restingRect(
        { top: 420, left: 110, width: 150, height: 50 },
        {
          ...identity,
          a: 0.5,
          d: 0.5,
          e: 10,
          f: 20,
          originX: 0,
          originY: 0,
        },
      ),
    ).toEqual({ top: 400, bottom: 500, left: 100, right: 400, width: 300, height: 100 });
  });

  test("a rotated box is returned as measured", () => {
    const rect = { top: 10, left: 20, width: 30, height: 40 };
    expect(restingRect(rect, { a: 0, b: 1, c: -1, d: 0, e: 0, f: 0, originX: 15, originY: 20 })).toEqual({
      top: 10,
      bottom: 50,
      left: 20,
      right: 50,
      width: 30,
      height: 40,
    });
  });
});
