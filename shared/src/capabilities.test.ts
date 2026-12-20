import { describe, expect, test } from "bun:test";
import { CAPABILITIES } from "./types.ts";

describe("CAPABILITIES", () => {
  // Appending at the end made every two branches that added a flag conflict.
  test("keys stay sorted, so a new flag goes in at its sorted place", () => {
    const keys = Object.keys(CAPABILITIES);
    expect(keys).toEqual(keys.toSorted());
  });

  test("each flag's wire value is its own key", () => {
    for (const [key, value] of Object.entries(CAPABILITIES)) expect(key).toBe(value);
  });
});
