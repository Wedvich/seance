import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { SCRIM_ALPHA, THEME_COLOR, underScrim } from "../src/theme-color.ts";

const tokens = readFileSync(new URL("../src/tokens.css", import.meta.url), "utf8");

function token(block: RegExp, name: string): string {
  const body = block.exec(tokens)?.[1] ?? "";
  return new RegExp(`--${name}:\\s*([^;]+);`, "u").exec(body)?.[1]?.trim() ?? "";
}

describe("system bar colours", () => {
  test("match each theme's sur, so the status bar continues the header", () => {
    expect(token(/html\[data-theme="light"\]\s*\{([^}]*)\}/u, "sur")).toBe(THEME_COLOR.light);
    expect(token(/html\[data-theme="dark"\]\s*\{([^}]*)\}/u, "sur")).toBe(THEME_COLOR.dark);
  });

  test("dim by the scrim tokens.css paints", () => {
    expect(token(/:root\s*\{([^}]*)\}/u, "scrim")).toBe(`rgba(0, 0, 0, ${SCRIM_ALPHA})`);
  });

  test("under the scrim, a colour is what the dimmed page shows", () => {
    expect(underScrim("#1c1a22")).toBe("#0f0e13");
    expect(underScrim("#ffffff")).toBe("#8c8c8c");
    expect(underScrim("#000000")).toBe("#000000");
  });
});
