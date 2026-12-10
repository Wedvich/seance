import { readFileSync } from "node:fs";
import { describe, expect, test } from "bun:test";

const screen = readFileSync(new URL("../src/screen.css", import.meta.url), "utf8").replaceAll(/\/\*[\s\S]*?\*\//gu, "");

/** The declarations of the one top-level rule whose selector is exactly `selector`. */
function declarations(selector: string): string {
  const match = new RegExp(`(?:^|\\})\\s*${selector.replaceAll(".", "\\.")}\\s*\\{([^}]*)\\}`, "u").exec(screen);
  if (match?.[1] === undefined) throw new Error(`no rule for ${selector}`);
  return match[1];
}

/**
 * A waiting ring can be on screen for hours (a task behind the in-flight caps),
 * and an endless one keeps the compositor producing frames the whole time.
 */
describe("the waiting rings", () => {
  for (const ring of ["relay-sonar", "stage-sonar"]) {
    test(`.${ring} swells a few times, then rests still`, () => {
      const body = declarations(`.${ring}`);
      expect(body).not.toContain("infinite");
      const animation = /animation:([^;]*);/u.exec(body)?.[1] ?? "";
      const [swell, rest] = animation.split(",").map((part) => part.trim());
      expect(swell).toStartWith(`${ring} `);
      expect(swell).toEndWith("forwards");
      // The rest is listed last so it wins once it starts, and starts when the swells end.
      expect(rest).toStartWith(`${ring}-rest `);
      expect(rest).toContain("calc(var(--sonar-cycle) * var(--sonar-cycles))");
      expect(rest).toEndWith("forwards");
      expect(screen).toContain(`@keyframes ${ring}-rest`);
    });
  }
});

/**
 * A capped Queue menu (menu.tsx) shrinks the preview block alone, and within it
 * the rows, never the headline: the headline is the answer the block exists for.
 */
describe("the menu's preview block, capped", () => {
  test("the label and headline keep their height; the rows take the shrink", () => {
    expect(declarations(".menu-preview")).toContain("flex-shrink: 1");
    expect(declarations(".menu-preview .label,\n.menu-preview .decision-headline")).toContain("flex-shrink: 0");
    const rows = declarations(".menu-preview .decision-lines");
    expect(rows).toContain("min-height: 0");
    expect(rows).toContain("overflow: hidden");
  });

  test("a menu's commands never shrink", () => {
    expect(declarations(".menu > :not\\(.menu-preview\\)")).toContain("flex-shrink: 0");
  });
});

/**
 * The close transition holds `display: flex` for its length, so a declaration
 * made only while open snaps back on the first closing frame: the panel fades
 * out as a collapsed row.
 */
describe("the menu popover", () => {
  test("declares nothing while open but display, its open timing and what it transitions", () => {
    const transitioned = (/transition:([^;]*);/u.exec(declarations(".menu"))?.[1] ?? "")
      .split(",")
      .map((part) => part.trim().split(/\s+/u)[0]);
    const open = [...declarations(".menu:popover-open").matchAll(/([\w-]+)\s*:/gu)].map((match) => match[1]);
    expect(transitioned).toContain("display");
    expect(open).toContain("display");
    expect(open.filter((property) => property !== "transition" && !transitioned.includes(property))).toEqual([]);
  });
});
